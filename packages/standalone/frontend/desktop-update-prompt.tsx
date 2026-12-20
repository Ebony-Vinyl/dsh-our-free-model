import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownToLine, ArrowRight, ArrowUpFromLine, CircleAlert, ExternalLink, RotateCw, ShieldCheck, Sparkles, X } from './system/icons'
import { Button } from './components/ui'
import { ReleaseNotesContent } from './components/release-notes'
import { useModalDialog } from './components/interaction/hooks'
import { management } from './management'
import { t } from './i18n.mjs'
import {
  bytes, desktopUpdatePromptDue, hasDesktopBridge,
  type NativeWindow, type UpdateSignal, type UpdateStatus,
} from './desktop-update-types'
import './desktop-update-prompt.css'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Global desktop update surface. It performs one background discovery per app
 *  session for native builds, opens the prompt automatically when a release is
 *  due, and keeps snooze/never scoped to the exact release version. */
export function DesktopUpdatePrompt({ active, onUpdate }: { active: boolean; onUpdate?: (signal: UpdateSignal) => void }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [requesting, setRequesting] = useState(false)
  const [installing, setInstalling] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const live = useRef(true)
  const discovered = useRef(false)
  const lastCheckAttempt = useRef(0)
  const busyRef = useRef(false)
  const signalRef = useRef<UpdateSignal>({ available: false, version: '' })
  const native = hasDesktopBridge()

  const publish = useCallback((value: UpdateStatus | null) => {
    setStatus(value)
    const available = desktopUpdatePromptDue(value)
    const next = { available, version: available ? value?.latest?.version ?? '' : '' }
    if (signalRef.current.available !== next.available || signalRef.current.version !== next.version) {
      signalRef.current = next
      onUpdate?.(next)
    }
  }, [onUpdate])

  const checkNow = useCallback(async (openWhenDue: boolean) => {
    lastCheckAttempt.current = Date.now()
    let value = await management<UpdateStatus>('/desktop-update/check', {})
    if (!live.current) return value
    for (let attempt = 0; attempt < 170 && live.current && value.phase === 'checking'; attempt++) {
      await sleep(700)
      if (!live.current) return value
      value = await management<UpdateStatus>('/desktop-update')
    }
    if (!live.current) return value
    publish(value)
    if (openWhenDue && desktopUpdatePromptDue(value)) setOpen(true)
    return value
  }, [publish])

  useEffect(() => {
    live.current = true
    if (!active || !native) {
      publish(null)
      setOpen(false)
      return () => { live.current = false }
    }
    if (discovered.current) return () => { live.current = false }
    discovered.current = true
    void (async () => {
      try {
        let value = await management<UpdateStatus>('/desktop-update')
        if (!live.current) return
        publish(value)
        if (desktopUpdatePromptDue(value)) { setOpen(true); return }
        if (!value.supported) return
        await checkNow(true)
      } catch { /* Background discovery stays quiet; the updates page retries manually. */ }
    })()
    return () => { live.current = false }
  }, [active, native, publish, checkNow])

  // A long-running desktop session still learns about new releases: when the
  // window comes back after the check cadence, run one throttled background check.
  useEffect(() => {
    if (!active || !native) return
    const onVisible = () => {
      if (document.hidden || !discovered.current || busyRef.current) return
      if (status?.supported !== true) return
      if (Date.now() - lastCheckAttempt.current < 6 * 60 * 60_000) return
      busyRef.current = true
      void checkNow(true).catch(() => {}).finally(() => { busyRef.current = false })
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [active, native, checkNow, status?.supported])

  useEffect(() => {
    if (!open) return
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const value = await management<UpdateStatus>('/desktop-update')
        if (!alive) return
        publish(value)
        timer = setTimeout(() => { void poll() }, 900)
      } catch {
        if (alive) timer = setTimeout(() => { void poll() }, 2500)
      }
    }
    void poll()
    return () => { alive = false; clearTimeout(timer) }
  }, [open, publish])

  // "Later" is stored with a timestamp, so a long-running app should still
  // re-open the prompt when that version's snooze expires.
  useEffect(() => {
    if (!active || !native || status?.prompt?.never === true) return
    const until = Number(status?.prompt?.snoozedUntil ?? 0)
    if (!Number.isFinite(until) || until <= Date.now()) return
    const timer = setTimeout(() => {
      if (!live.current) return
      void management<UpdateStatus>('/desktop-update').then(value => {
        if (!live.current) return
        publish(value)
        if (desktopUpdatePromptDue(value)) setOpen(true)
      }).catch(() => {})
    }, Math.min(until - Date.now() + 250, 0x7fffffff))
    return () => clearTimeout(timer)
  }, [active, native, status?.prompt?.snoozedUntil, status?.prompt?.never, publish])

  const busy = requesting || installing || status?.phase === 'checking' || status?.phase === 'downloading'
  const close = () => { if (!busy && !installing) setOpen(false) }
  useModalDialog(dialog, open, close)

  const runAction = async (name: 'check' | 'download') => {
    if (busyRef.current) return
    busyRef.current = true
    setRequesting(true)
    setError('')
    try {
      const value = await management<UpdateStatus>(`/desktop-update/${name}`, {})
      if (live.current) publish(value)
    } catch (reason) {
      if (live.current) setError(reason instanceof Error ? reason.message : t('upd.requestFailed'))
    } finally {
      busyRef.current = false
      if (live.current) setRequesting(false)
    }
  }

  const remember = async (action: 'later' | 'never') => {
    if (busyRef.current) return
    busyRef.current = true
    setRequesting(true)
    setError('')
    try {
      const result = await management<{ ok: boolean; status?: UpdateStatus }>('/desktop-update/prompt', { action })
      if (!live.current) return
      const next = result?.status ?? await management<UpdateStatus>('/desktop-update')
      if (!live.current) return
      publish(next)
      setOpen(false)
    } catch (reason) {
      if (live.current) setError(reason instanceof Error ? reason.message : t('upd.requestFailed'))
    } finally {
      busyRef.current = false
      if (live.current) setRequesting(false)
    }
  }

  const install = async () => {
    if (busyRef.current || status?.phase !== 'ready') return
    busyRef.current = true
    setInstalling(true)
    setError('')
    try {
      await (window as NativeWindow).__TAURI__!.core!.invoke('install_desktop_update')
    } catch (reason) {
      if (!live.current) return
      setError(String(reason))
      setInstalling(false)
      busyRef.current = false
    }
  }

  if (!open || !status?.latest) return null
  const release = status.latest
  const percentage = status.total > 0 ? Math.min(100, Math.round(status.received / status.total * 100)) : 0
  const failure = error || status.error
  const downloading = status.phase === 'downloading'

  return createPortal(
    <dialog ref={dialog} className="ofm-update-dialog" aria-labelledby="ofm-update-title" aria-describedby="ofm-update-subtitle"
      aria-modal="true" aria-busy={busy || undefined}
      onClick={event => { if (event.target === event.currentTarget) close() }}
      onCancel={event => { event.preventDefault(); close() }}>
      <span className="ofm-update-aurora" aria-hidden="true" />
      <header className="ofm-update-hero">
        <span className="ofm-update-icon" aria-hidden="true"><ArrowUpFromLine size={22} weight="bold" /></span>
        <div className="ofm-update-heading">
          <span className="ofm-update-eyebrow">{t('upd.prompt.eyebrow')}</span>
          <h2 id="ofm-update-title">{t.format('upd.prompt.title', { version: release.version })}</h2>
          <p id="ofm-update-subtitle">{t.format('upd.prompt.sub', { current: status.currentVersion || '—', latest: release.version })}</p>
        </div>
        <button type="button" className="ofm-update-close" aria-label={t('action.close')} title={t('action.close')}
          disabled={busy || installing} onClick={close}><X size={18} /></button>
      </header>

      <div className="ofm-update-versions">
        <div className="ofm-update-version">
          <span>{t('upd.current')}</span>
          <strong>v{status.currentVersion || '—'}</strong>
        </div>
        <span className="ofm-update-arrow" aria-hidden="true"><ArrowRight size={17} weight="bold" /></span>
        <div className="ofm-update-version is-latest">
          <span>{t('upd.latest')}</span>
          <strong>v{release.version}</strong>
          <em>NEW</em>
        </div>
      </div>

      <section className="ofm-update-notes" aria-labelledby="ofm-update-notes-title">
        <div className="ofm-update-notes-head">
          <div>
            <span className="ofm-update-notes-eyebrow"><Sparkles size={12} weight="fill" aria-hidden="true" />{t('upd.prompt.notesSource')}</span>
            <h3 id="ofm-update-notes-title">{t('upd.prompt.notesTitle')}</h3>
          </div>
          {release.releaseURL && <a href={release.releaseURL} target="_blank" rel="noopener noreferrer">
            {t('upd.releaseLink')}<ExternalLink size={13} aria-hidden="true" />
          </a>}
        </div>
        <div className="ofm-update-notes-scroll">
          <ReleaseNotesContent notes={release.notes} empty={t('upd.notesEmpty')} />
        </div>
      </section>

      {(status.phase === 'checking' || downloading || status.phase === 'ready' || installing || failure) && <div className="ofm-update-state" role="status">
        {status.phase === 'checking' && <>
          <div className="ofm-update-progress-meta"><span>{t('upd.checking')}</span></div>
          <div className="ofm-update-progress is-indeterminate" role="progressbar" aria-label={t('upd.checking')}><i /></div>
        </>}
        {downloading && <>
          <div className="ofm-update-progress-meta">
            <span>{t('upd.downloading')}</span>
            <span>{percentage}% · {bytes(status.received)} / {bytes(status.total)}</span>
          </div>
          <div className="ofm-update-progress" role="progressbar" aria-label={t('upd.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}>
            <i style={{ width: `${Math.max(4, percentage)}%` }} />
          </div>
        </>}
        {status.phase === 'ready' && <p className="ofm-update-ready"><ShieldCheck size={16} weight="duotone" aria-hidden="true" />{t('upd.ready')}</p>}
        {installing && <p className="ofm-update-ready"><RotateCw size={16} aria-hidden="true" />{t('upd.preparing')}</p>}
        {failure && <p className="ofm-update-error" role="alert"><CircleAlert size={15} aria-hidden="true" /><span>{failure}</span></p>}
      </div>}

      <footer className="ofm-update-footer">
        <p className="ofm-update-scope">{t.format('upd.prompt.scope', { version: release.version })}</p>
        <div className="ofm-update-actions">
          <Button variant="outline" disabled={busy || installing} onClick={() => { void remember('later') }}>{t('upd.prompt.later')}</Button>
          <Button variant="ghost" disabled={busy || installing} title={t('upd.prompt.neverHint')} onClick={() => { void remember('never') }}>{t('upd.prompt.never')}</Button>
          {status.phase === 'ready'
            ? <Button busy={installing} disabled={busy || installing} onClick={() => { void install() }}><RotateCw size={15} aria-hidden="true" />{t('upd.install')}</Button>
            : <Button busy={downloading || requesting || status.phase === 'checking'} disabled={busy || installing} onClick={() => { void runAction('download') }}>
              <ArrowDownToLine size={15} aria-hidden="true" />{downloading ? t('upd.downloading') : t('upd.download')}{release.size ? ` · ${bytes(release.size)}` : ''}
            </Button>}
        </div>
      </footer>
    </dialog>,
    document.body,
  )
}
