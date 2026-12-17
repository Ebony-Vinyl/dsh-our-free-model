import { useEffect, useRef, useState } from 'react'
import { Button } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import { Field, Notice } from '../components'
import { useHub } from '../state'
import { marketApi } from './api'
import { marketFailure } from './hooks'

export function TokenDialog({ configured, onStatus, onClose }: { configured: boolean | null; onStatus(value: boolean): void; onClose(): void }) {
  const hub = useHub(), input = useRef<HTMLInputElement>(null)
  const previousFocus = useRef(document.activeElement)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => { operation.current?.abort(); const previous = previousFocus.current; if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }) }, [])
  // Never store a token in React state, a URL, a read DTO, or browser storage.
  const save = async (clear = false) => {
    if (busy) return
    let token = clear ? '' : input.current?.value.trim() ?? ''
    if (!clear && !token) { input.current?.focus(); return }
    if (input.current) input.current.value = ''
    const controller = new AbortController(); operation.current = controller
    setBusy(true); setError('')
    try {
      const result = clear ? await marketApi.clearToken(controller.signal) : await marketApi.token(token, controller.signal)
      if (!controller.signal.aborted) { onStatus(result.configured); void hub.refresh() }
    } catch (reason) { if (!controller.signal.aborted) setError(marketFailure(reason)) }
    finally { token = ''; operation.current = null; setBusy(false) }
  }
  const close = () => { operation.current?.abort(); if (input.current) input.current.value = ''; onClose() }
  return <WorkbenchDialog title={t('lh.market.token')} onClose={close} busy={busy}><div className="lh-dialog-body lh-market-token">
    <p className="lh-help">{t('lh.market.tokenHelp')}</p>
    <p role="status">{t(configured == null ? 'lh.market.tokenUnknown' : configured ? 'lh.market.tokenSaved' : 'lh.market.tokenAbsent')}</p>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <Field label={t('lh.market.token')}><input className="ui-input" ref={input} type="password" autoComplete="off" name="hf-market-token" maxLength={512} disabled={busy} autoFocus /></Field>
      <div className="lh-actions"><Button type="submit" busy={busy}>{t('lh.action.save')}</Button><Button variant="outline" disabled={busy} onClick={() => void save(true)}>{t('lh.market.clearToken')}</Button></div>
    </form>
    {error && <Notice error>{error}</Notice>}
  </div><div className="lh-dialog-footer"><Button variant="outline" disabled={busy} onClick={close}>{t('lh.action.close')}</Button></div></WorkbenchDialog>
}
