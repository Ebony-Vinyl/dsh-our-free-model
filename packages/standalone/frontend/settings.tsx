import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ChevronDown, CircleAlert, Check, LoaderCircle, RotateCcw, Save, Settings2, RefreshCw, ShieldCheck } from './system/icons'
import { Badge, Button, Card, Input } from './components/ui'
import { BunRuntimeCard } from './bun-runtime-card'
import { t } from './i18n.mjs'
import { settingsDraft, settingsChanged, syncSettings, validateSettingsDraft } from './settings-data.mjs'
import { visibilityCopy } from './visibility-data.mjs'
import type { Host, Summary } from './types'
import './settings.css'

type Draft = ReturnType<typeof settingsDraft>
type NumberField = 'defaultMaxTokens' | 'probeIntervalMinutes' | 'laneMaxTries' | 'subscriptionIntervalSeconds'
const connectionError = (reason: unknown) => reason instanceof Error
  ? reason.name === 'TimeoutError' ? t('notice.saveTimeout')
    : reason instanceof TypeError && /fetch/i.test(reason.message) ? t('notice.saveFetchFailed')
    : reason.message : t('notice.saveErrorFallback')

export function Settings({ summary, host, active }: { summary: Summary; host: Host; active: boolean }) {
  const visibility = visibilityCopy(document.documentElement.lang)
  const [state, setState] = useState(() => ({ saved: summary.settings, draft: settingsDraft(summary.settings) }))
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<NumberField | 'mihomoPath' | 'tlsCertPath' | 'tlsKeyPath', string>>>({})
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [exitNote, setExitNote] = useState('')
  const [clearingExits, setClearingExits] = useState(false)
  const savingRef = useRef(false)
  const advanced = useRef<HTMLDetailsElement>(null)
  const mounted = useRef(true)
  const activeRef = useRef(active)
  const generation = useRef(0)
  activeRef.current = active
  useEffect(() => () => { mounted.current = false; generation.current++ }, [])
  useEffect(() => {
    if (!active) { generation.current++; setMessage(''); setError('') }
  }, [active])
  useEffect(() => {
    setState(previous => syncSettings(previous, summary.settings, savingRef.current))
  }, [summary.settings])
  const dirty = settingsChanged(state.draft, state.saved)
  // Masked labels only — the addresses themselves never reach this page.
  const laneExitLabels: string[] = summary.settings.freeLane?.proxies ?? []
  const egress = summary.settings.egress
  const clearExits = async () => {
    if (clearingExits || !activeRef.current) return
    setClearingExits(true)
    setExitNote('')
    try {
      const cleared = await host.clearLaneExits()
      if (!mounted.current) return
      setExitNote(t.format('cfg.exitCleared', { n: cleared }))
      try { await host.refresh() } catch { /* 冷却已清，刷新失败不影响结论 */ }
    } catch (reason) {
      if (mounted.current) setExitNote(connectionError(reason))
    } finally {
      if (mounted.current) setClearingExits(false)
    }
  }
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setState(previous => ({ ...previous, draft: {
      ...previous.draft, [key]: value,
      ...(key === 'egressUrl' ? { egressClearUrl: false } : {}),
    } }))
    setErrors(previous => ({ ...previous, [key]: undefined,
      ...(key === 'clearMihomoPath' ? { mihomoPath: undefined } : {}),
    }))
    setMessage(''); setError('')
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (savingRef.current || !activeRef.current) return
    const validation = validateSettingsDraft(state.draft, state.saved)
    setErrors(validation.errors); setMessage(''); setError('')
    if (!validation.patch) {
      if (advanced.current && (validation.errors.subscriptionIntervalSeconds || validation.errors.mihomoPath)) {
        advanced.current.open = true
      }
      const first = Object.keys(validation.errors)[0]
      document.getElementById(`setting-${first}`)?.focus()
      return
    }
    const started = ++generation.current
    const feedbackCurrent = () => mounted.current && activeRef.current && started === generation.current
    savingRef.current = true
    setSaving(true)
    try {
      const saved = await host.saveSettings(validation.patch)
      if (!mounted.current) return
      setState({ saved, draft: settingsDraft(saved) })
      if (feedbackCurrent()) setMessage(t('notice.saved'))
      // 保存结果已确认；后续读取失败不能误报为保存失败。
      try { await host.refresh() } catch {
        if (feedbackCurrent()) setMessage(t('notice.savedRefreshPending'))
      }
    } catch (reason) {
      if (feedbackCurrent()) setError(connectionError(reason))
    } finally {
      savingRef.current = false
      if (mounted.current) setSaving(false)
    }
  }
  const timing = (label: string, help: string) =>
    <span className="settings-timing" title={help}>{label}</span>
  const toggle = (name: 'enabled' | 'exposeRegionModels' | 'streamRecovery' | 'standaloneProbe' | 'autoProbeModels', label: string, help: string, disabled = false, effect?: string, effectHelp?: string) =>
    <label className="settings-field" key={name}>
      <span><strong>{label}{effect && timing(effect, effectHelp ?? '')}</strong><small>{help}</small></span>
      <input type="checkbox" role="switch" name={name} className="settings-toggle" disabled={disabled}
        checked={state.draft[name]} onChange={event => update(name, event.target.checked)} />
    </label>
  const numeric = (name: NumberField, label: string, help: string, min: number, max: number, effect?: string, effectHelp?: string) =>
    <div className="settings-field settings-number-field">
      <label htmlFor={`setting-${name}`}><strong>{label}{effect && timing(effect, effectHelp ?? '')}</strong><small>{help}</small></label>
      <div className="settings-number"><Input id={`setting-${name}`} name={name} type="number" min={min} max={max} step={1}
        value={state.draft[name]} onChange={event => update(name, event.target.value)}
        aria-invalid={!!errors[name]} aria-describedby={errors[name] ? `setting-error-${name}` : undefined} />
        {errors[name] ? <p id={`setting-error-${name}`} className="settings-field-error" role="alert"><CircleAlert size={12} />{errors[name]}</p>
          : <span className="settings-hint">{min}–{max}</span>}
      </div>
    </div>
  if (!active) return null
  const statusClass = saving ? 'settings-status-saving' : dirty ? 'settings-status-dirty' : message ? 'settings-status-saved' : ''
  return <div className="settings-browser" data-testid="settings-ready">
    <header className="dashboard-heading"><div><div className="heading-eyebrow">MANAGEMENT / SETTINGS</div>
      <h1>{t('cfg.heading')}</h1><p>{t('cfg.sub')}</p></div>
      <Badge tone={summary.settings.enabled ? 'success' : 'warning'}>{summary.settings.enabled ? t('cfg.serviceEnabled') : t('cfg.servicePaused')}</Badge>
    </header>
    <form onSubmit={event => { void submit(event) }} noValidate>
      <fieldset disabled={saving} className="settings-fieldset">
        <Card className="settings-card"><div className="settings-card-heading"><Settings2 size={18} weight="duotone" /><div><h2>{t('cfg.inferenceTitle')}</h2><p>{t('cfg.inferenceSub')}</p></div></div>
          {toggle('enabled', t('cfg.enabled'), t('cfg.enabledHelp'), false, visibility.timingLive, visibility.timingLiveHelp)}
          {toggle('exposeRegionModels', t('cfg.exposeRegion'), t('cfg.exposeRegionHelp'), false, visibility.timingLive, visibility.timingLiveHelp)}
          {toggle('streamRecovery', t('cfg.recovery'), t('cfg.recoveryHelp'), false, visibility.timingNextRequest, visibility.timingNextRequestHelp)}
          {numeric('defaultMaxTokens', t('cfg.maxTokens'), t('cfg.maxTokensHelp'), 512, 131072, visibility.timingNextRequest, visibility.timingNextRequestHelp)}
          <p className="settings-note" role="note"><CircleAlert size={15} /><span>{visibility.managedInModels}</span></p>
        </Card>
        <Card className="settings-card"><div className="settings-card-heading"><RefreshCw size={18} weight="duotone" /><div><h2>{t('cfg.refreshTitle')}</h2><p>{t('cfg.refreshSub')}</p></div></div>
          {numeric('probeIntervalMinutes', t('cfg.interval'), t('cfg.intervalHelp'), 1, 1440, visibility.timingNextCycle, visibility.timingNextCycleHelp)}
          {toggle('standaloneProbe', t('cfg.probe'), t('cfg.probeHelp'), true, visibility.timingNextCycle, visibility.timingNextCycleHelp)}
          {toggle('autoProbeModels', t('cfg.autoProbe'), t('cfg.autoProbeHelp'), false, visibility.timingNextCycle, visibility.timingNextCycleHelp)}
          <p className="settings-note" role="note"><CircleAlert size={15} /><span>{summary.automaticRefresh
            ? t('cfg.refreshOn')
            : t('cfg.refreshOff')}</span></p>
        </Card>
        <Card className="settings-card"><div className="settings-card-heading"><ShieldCheck size={18} weight="duotone" /><div><h2>{t('cfg.laneTitle')}</h2><p>{t('cfg.laneSub')}</p></div></div>
          <div className="settings-field settings-exits-field">
            <label htmlFor="setting-laneExits"><strong>{t('cfg.laneExitsLabel')}{timing(visibility.timingNextConnection, visibility.timingNextConnectionHelp)}</strong><small>{t('cfg.laneExitsHelp')}</small></label>
            <textarea id="setting-laneExits" name="laneExits" rows={4} className="settings-textarea"
              placeholder={'http://127.0.0.1:7890\nsocks5://127.0.0.1:1080'}
              value={state.draft.laneExits} onChange={event => update('laneExits', event.target.value)} />
            <p className="settings-hint">{t('cfg.laneExitsHint')}</p>
          </div>
          {egress && <div className="settings-field settings-exit-field" id="ofm-eac-egress">
            <span><strong>{t('cfg.eacEgressTitle')}</strong><small>{t('cfg.eacEgressHelp')}</small></span>
            <div className="settings-egress-fields">
              <label className="settings-egress-toggle"><input type="checkbox" name="eac-egress-enabled"
                checked={state.draft.egressEnabled} onChange={event => update('egressEnabled', event.target.checked)} />{t('cfg.eacEgressEnabled')}</label>
              <label htmlFor="setting-eac-egress-mode"><strong>{t('cfg.eacEgressMode')}</strong>
                <select id="setting-eac-egress-mode" value={state.draft.egressMode}
                  onChange={event => update('egressMode', event.target.value as 'client' | 'subscription')}>
                  <option value="client">{t('cfg.eacEgressClient')}</option>
                  <option value="subscription">{t('cfg.eacEgressSubscription')}</option>
                </select>
              </label>
              <label htmlFor="setting-eac-egress-url"><strong>{t('cfg.eacEgressUrl')}</strong>
                <input id="setting-eac-egress-url" name="eac-egress-url" type="password" autoComplete="new-password"
                  placeholder={egress.hasUrl ? t('cfg.eacEgressReplace') : state.draft.egressMode === 'subscription' ? 'https://…' : 'http://127.0.0.1:7890'}
                  value={state.draft.egressUrl} onChange={event => update('egressUrl', event.target.value)} />
              </label>
              <p className="settings-hint" role="status">{egress?.hasUrl
                ? t.format('cfg.eacEgressStored', { address: egress.urlLabel || '—' }) : t('cfg.eacEgressMissing')}</p>
              {egress?.hasUrl && <Button variant="outline" type="button" disabled={saving}
                onClick={() => setState(previous => ({ ...previous, draft: { ...previous.draft, egressEnabled: false, egressUrl: '', egressClearUrl: true } }))}>
                {t('cfg.eacEgressClear')}</Button>}
              {state.draft.egressMode === 'subscription' && <details className="settings-egress-advanced" ref={advanced}>
                <summary><strong>{t('cfg.eacEgressAdvanced')}</strong><ChevronDown size={15} aria-hidden="true" /></summary>
                <div className="settings-egress-options">
                  <div className="settings-egress-path">
                    <label htmlFor="setting-mihomoPath"><strong>{t('cfg.eacEgressPath')}</strong>
                      <Input id="setting-mihomoPath" name="mihomoPath" autoComplete="off" spellCheck={false}
                        disabled={state.draft.clearMihomoPath} placeholder={egress.hasMihomoPath && !state.draft.clearMihomoPath
                          ? t('cfg.eacEgressKeepPath') : t('cfg.eacEgressAutoPath')}
                        value={state.draft.clearMihomoPath ? '' : state.draft.mihomoPath}
                        onChange={event => update('mihomoPath', event.target.value)}
                        aria-invalid={!!errors.mihomoPath} aria-describedby={errors.mihomoPath ? 'setting-error-mihomoPath' : undefined} />
                    </label>
                    {errors.mihomoPath && <p className="settings-field-error" id="setting-error-mihomoPath" role="alert">
                      <CircleAlert size={12} />{errors.mihomoPath}</p>}
                    {egress.hasMihomoPath && <label className="settings-egress-toggle">
                      <input type="checkbox" name="clearMihomoPath" checked={state.draft.clearMihomoPath}
                        onChange={event => update('clearMihomoPath', event.target.checked)} />{t('cfg.eacEgressResetPath')}
                    </label>}
                  </div>
                  {numeric('subscriptionIntervalSeconds', t('cfg.eacEgressInterval'), t('cfg.eacEgressIntervalHelp'), 60, 604800)}
                </div>
              </details>}
            </div>
          </div>}
          {numeric('laneMaxTries', t('cfg.laneMaxTries'), t('cfg.laneMaxTriesHelp'), 1, 8, visibility.timingNextConnection, visibility.timingNextConnectionHelp)}
          <div className="settings-field">
            <span><strong>{t('cfg.currentExits')}</strong><small>{laneExitLabels.length === 0 ? t('cfg.currentExitsEmpty') : t('cfg.currentExitsHelp')}</small></span>
            <ul className="settings-exit-list">
              {laneExitLabels.map((label, index) => <li key={`${label}:${index}`}><code>{label}</code></li>)}
            </ul>
          </div>
          <div className="settings-field">
            <span><strong>{t('cfg.exitCooldown')}</strong><small>{t('cfg.exitCooldownHelp')}</small></span>
            <Button variant="outline" disabled={saving || clearingExits} onClick={() => { void clearExits() }}>
              {clearingExits ? <LoaderCircle size={15} className="spinning" /> : <RotateCcw size={15} />}{clearingExits ? t('cfg.clearingExits') : t('cfg.clearCooldown')}
            </Button>
          </div>
          {exitNote && <p className="settings-hint" role="status">{exitNote}</p>}
        </Card>
        <BunRuntimeCard active={active} />
        <Card className="settings-card">
          <div className="settings-card-heading"><ShieldCheck size={18} weight="duotone" /><div><h2>{t('cfg.tlsTitle')}</h2><p>{t('cfg.tlsSub')}</p></div></div>
          <div className="settings-field">
            <label htmlFor="setting-tlsCertPath"><strong>{t('cfg.tlsCert')}</strong><small>{t('cfg.tlsCertHelp')}</small></label>
            <Input id="setting-tlsCertPath" name="tlsCertPath" autoComplete="off" spellCheck={false}
              placeholder={'C:\\certs\\ofm.crt  /  /etc/ofm/ofm.crt'}
              value={state.draft.tlsCertPath} onChange={event => update('tlsCertPath', event.target.value)}
              aria-invalid={!!errors.tlsCertPath} aria-describedby={errors.tlsCertPath ? 'setting-error-tlsCertPath' : undefined} />
            {errors.tlsCertPath && <p className="settings-field-error" id="setting-error-tlsCertPath" role="alert"><CircleAlert size={12} />{errors.tlsCertPath}</p>}
          </div>
          <div className="settings-field">
            <label htmlFor="setting-tlsKeyPath"><strong>{t('cfg.tlsKey')}</strong><small>{t('cfg.tlsKeyHelp')}</small></label>
            <Input id="setting-tlsKeyPath" name="tlsKeyPath" autoComplete="off" spellCheck={false}
              placeholder={'C:\\certs\\ofm.key  /  /etc/ofm/ofm.key'}
              value={state.draft.tlsKeyPath} onChange={event => update('tlsKeyPath', event.target.value)}
              aria-invalid={!!errors.tlsKeyPath} aria-describedby={errors.tlsKeyPath ? 'setting-error-tlsKeyPath' : undefined} />
            {errors.tlsKeyPath && <p className="settings-field-error" id="setting-error-tlsKeyPath" role="alert"><CircleAlert size={12} />{errors.tlsKeyPath}</p>}
          </div>
          {summary.tls?.error
            ? <p className="settings-field-error" role="alert"><CircleAlert size={12} />{t('cfg.tlsError').replace('{code}', summary.tls.error)}</p>
            : <p className="settings-hint">{t('cfg.tlsRestart')}</p>}
        </Card>
        <div className="settings-footer"><span role="status" aria-live="polite" className={statusClass}><span className="settings-status-dot" aria-hidden="true" />{saving ? t('cfg.saving') : dirty ? t('cfg.unsaved') : message || t('cfg.synced')}</span>
          <div className="settings-actions"><Button variant="outline" disabled={!dirty || saving} onClick={() => {
            setState(previous => ({ ...previous, draft: settingsDraft(previous.saved) }))
            setErrors({}); setError(''); setMessage('')
          }}><RotateCcw size={15} />{t('cfg.discard')}</Button>
            <Button type="submit" disabled={!dirty || saving}>{saving ? <LoaderCircle size={15} className="spinning" /> : message && !dirty ? <Check size={15} /> : <Save size={15} />}{saving ? t('cfg.savingButton') : t('cfg.save')}</Button></div>
        </div>
      </fieldset>
      {error && <p className="settings-save-error" role="alert"><CircleAlert size={16} /><span>{error}</span></p>}
    </form>
    <p className="footnote">{t('cfg.footnote')} {visibility.externalFileNote}</p>
  </div>
}
