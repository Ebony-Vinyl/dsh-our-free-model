import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Cable, Check, CircleCheck, Copy, Eye, EyeOff, KeyRound, Link2, LockKeyhole, Network, RotateCcw, ShieldAlert, Terminal } from './system/icons'
import { Badge, Button, Card, Input, Switch } from './components/ui'
import { t } from './i18n.mjs'
import type { Host, Summary } from './types'
// API 接入与服务设置共用同一套表单语言（分组卡片 / 字段行 / 凭据框）。
// 这个 import 是必需的：connection 在主包里，而 settings.css 原先只被
// 懒加载的 settings.tsx 引入 —— 只访问本页时样式根本没下载。
import './settings.css'

const AgentAccessDrawer = lazy(() => import('./agent-access-drawer'))

export function Connection({ summary, host, active }: { summary: Summary; host: Host; active: boolean }) {
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const [accessOpen, setAccessOpen] = useState(false)
  const savedLanEnabled = summary.settings.standaloneLanEnabled === true
  const savedLanPort = Number(summary.settings.standaloneLanPort ?? 0)
  const [lanEnabled, setLanEnabled] = useState(savedLanEnabled)
  const [lanPort, setLanPort] = useState(String(savedLanPort))
  const [lanKey, setLanKey] = useState('')
  const [lanKeyShown, setLanKeyShown] = useState(false)
  const lastSavedLan = useRef(`${savedLanEnabled}:${savedLanPort}`)
  useEffect(() => {
    const current = `${savedLanEnabled}:${savedLanPort}`
    if (lastSavedLan.current === current) return
    lastSavedLan.current = current
    setLanEnabled(savedLanEnabled)
    setLanPort(String(savedLanPort))
  }, [savedLanEnabled, savedLanPort])
  useEffect(() => {
    if (active) return
    setLanKey('')
    setLanKeyShown(false)
  }, [active])
  if (!active) return null
  const endpoint = `${summary.baseUrl}/v1`
  const model = summary.catalog.find(row => row.routable)?.id ?? 'MODEL_ID'
  const lan = summary.lan
  const lanAvailable = summary.capabilities?.lan !== false
  const lanRunning = lan?.running === true
  useEffect(() => {
    if (lanRunning) return
    setLanKey('')
    setLanKeyShown(false)
  }, [lanRunning])
  const lanUrl = lanRunning && lan?.port
    ? (lan.baseUrls?.[0] ?? (lan.addresses?.[0] ? `http://${lan.addresses[0]}:${lan.port}/v1` : ''))
    : ''
  const otherAddresses = (lan?.addresses ?? []).slice(1)
  const lanDirty = lanEnabled !== savedLanEnabled || lanPort.trim() !== String(savedLanPort)
  const example = `curl ${summary.baseUrl}/v1/chat/completions \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ model, messages: [{ role: 'user', content: t('conn.samplePrompt') }] })}'`
  const run = async (action: () => Promise<void>, message = '') => {
    setBusy(true); setNotice(''); setError('')
    try { await action(); if (message) setNotice(message) }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('err.operationFailed')) }
    finally { setBusy(false) }
  }
  const copy = async (id: string, text: string, message: string) => run(async () => {
    await host.copy(text)
    setCopied(id)
    window.setTimeout(() => setCopied(current => current === id ? '' : current), 1600)
  }, message)
  const toggleKey = () => void run(async () => {
    if (apiKey) { setApiKey(''); return }
    setApiKey(await host.getApiKey())
  })
  const rotate = () => {
    if (!window.confirm(t('conn.rotateConfirm'))) return
    void run(async () => setApiKey(await host.rotateKey()), t('conn.rotated'))
  }
  const applyLan = () => {
    const port = Number(lanPort)
    if (!/^\d+$/.test(lanPort.trim()) || !Number.isInteger(port) || port < 0 || port > 65535) {
      setNotice('')
      setError(t('conn.lanPortError'))
      return
    }
    void run(async () => {
      await host.saveSettings({ standaloneLanEnabled: lanEnabled, standaloneLanPort: port })
      await host.refresh()
    }, t('conn.lanSaved'))
  }
  const revealLanKey = () => void run(async () => {
    if (lanKeyShown) { setLanKeyShown(false); return }
    if (!lanKey) {
      const value = await host.request<{ key: string }>('/lan/key')
      setLanKey(value.key ?? '')
    }
    setLanKeyShown(true)
  })
  const copyLanKey = () => void run(async () => {
    let value = lanKey
    if (!value) {
      const answer = await host.request<{ key: string }>('/lan/key')
      value = answer.key ?? ''
      setLanKey(value)
    }
    await host.copy(value)
    setLanKeyShown(true)
    setCopied('lanKey')
    window.setTimeout(() => setCopied(current => current === 'lanKey' ? '' : current), 1600)
  }, t('conn.lanKeyCopied'))
  const rotateLanKey = () => {
    if (!window.confirm(t('conn.lanRotateConfirm'))) return
    void run(async () => {
      const answer = await host.request<{ key: string }>('/lan/key/rotate', { confirm: true })
      setLanKey(answer.key ?? '')
      setLanKeyShown(true)
      await host.refresh()
    }, t('conn.lanKeyRotated'))
  }
  return <div className="connection-browser" data-testid="connection-ready">
    <header className="dashboard-heading"><div><div className="heading-eyebrow">CONNECT YOUR TOOLS</div>
      <h1>{t('conn.heading')}</h1><p>{t('conn.sub')}</p></div>
      <Button variant="outline" onClick={event => { event.currentTarget.focus(); setAccessOpen(true) }}><Cable size={16} aria-hidden="true" />{t('access.open')}</Button></header>
    {accessOpen && <Suspense fallback={<p role="status">{t('ui.loading')}</p>}>
      <AgentAccessDrawer copy={host.copy} onClose={() => setAccessOpen(false)} />
    </Suspense>}
    {notice && <p className="connection-feedback" role="status"><CircleCheck size={15} />{notice}</p>}
    {error && <p className="connection-error" role="alert"><ShieldAlert size={16} />{error}</p>}
    <Card className="connection-card"><div className="connection-card-heading"><span className="cx-icon"><KeyRound size={16} /></span><div><h2>{t('conn.credentials')}</h2><p>{t('conn.credentialsSub')}</p></div></div>
      <label className="field-label" htmlFor="connection-endpoint">API Base URL</label>
      <div className="copy-field"><div className="cx-field"><Link2 size={14} /><input id="connection-endpoint" readOnly value={endpoint} /></div>
        <Button variant="outline" className={copied === 'endpoint' ? 'cx-copied' : undefined} disabled={busy} onClick={() => void copy('endpoint', endpoint, t('conn.copied'))}>{copied === 'endpoint' ? <Check size={14} /> : <Copy size={14} />}{t('conn.copyAddress')}</Button></div>
      <label className="field-label" htmlFor="connection-key">API Key</label>
      <div className="copy-field"><div className={`cx-field${apiKey ? ' cx-revealed' : ''}`}><LockKeyhole size={14} /><input id="connection-key" type={apiKey ? 'text' : 'password'} readOnly value={apiKey} placeholder={t('conn.revealPlaceholder')} /></div>
        <Button variant="outline" disabled={busy} onClick={toggleKey}>{apiKey ? <EyeOff size={14} /> : <Eye size={14} />}{apiKey ? t('conn.hideKey') : t('conn.showKey')}</Button>
        <Button variant="outline" className={copied === 'key' ? 'cx-copied' : undefined} disabled={!apiKey || busy} onClick={() => void copy('key', apiKey, t('conn.keyCopied'))}>{copied === 'key' ? <Check size={14} /> : <Copy size={14} />}{t('conn.copy')}</Button></div>
      <p className="footnote">{t('conn.keyNote')}</p>
    </Card>
    <Card className="connection-card"><div className="connection-card-heading"><span className="cx-icon"><Terminal size={16} /></span><div><h2>{t('conn.quickStart')}</h2><p>{t('conn.quickStartSub')}</p></div>
      <Button variant="ghost" className={copied === 'example' ? 'cx-copied' : undefined} disabled={busy} onClick={() => void copy('example', example, t('conn.exampleCopied'))}>{copied === 'example' ? <Check size={14} /> : <Copy size={14} />}{t('conn.copyExample')}</Button></div>
      <pre className="connection-example cx-code">{example}</pre>
    </Card>
    {lanAvailable && <Card className="connection-card connection-lan" data-testid="connection-lan">
      <div className="connection-card-heading"><span className="cx-icon"><Network size={16} /></span><div><h2>{t('conn.lanTitle')}</h2><p>{t('conn.lanSub')}</p></div></div>
      <div className="connection-lan-row">
        <div className="connection-lan-toggle"><Switch checked={lanEnabled} disabled={busy} onCheckedChange={setLanEnabled} aria-label={t('conn.lanEnabled')} /><span>{t('conn.lanEnabled')}</span></div>
        <Badge tone={lanRunning ? 'success' : 'neutral'} dot>{lanRunning ? t('conn.lanRunning') : t('conn.lanStopped')}</Badge>
      </div>
      <div className="connection-lan-port">
        <label className="field-label" htmlFor="connection-lan-port">{t('conn.lanPort')}</label>
        <div className="connection-lan-port-row">
          <Input id="connection-lan-port" inputMode="numeric" value={lanPort} disabled={busy}
            onChange={event => setLanPort(event.target.value.replace(/[^\d]/g, ''))} aria-describedby="connection-lan-port-hint" />
          <span className="footnote" id="connection-lan-port-hint">{t('conn.lanAuto')}</span>
        </div>
      </div>
      {lan?.error && <p className="connection-error" role="alert"><ShieldAlert size={16} />{t.format('conn.lanError', { message: lan.error })}</p>}
      <div className="connection-lan-actions">
        <Button variant="outline" disabled={busy || !lanDirty} onClick={applyLan}><Check size={14} />{t('conn.lanApply')}</Button>
      </div>
      <p className="footnote connection-lan-warning"><ShieldAlert size={14} />{t('conn.lanWarn')}</p>
      {lanRunning && <>
        <div className="connection-lan-address">
          <label className="field-label" htmlFor="connection-lan-url">{t('conn.lanUrl')}</label>
          <div className="copy-field">
            <div className="cx-field"><Link2 size={14} /><input id="connection-lan-url" readOnly value={lanUrl || t('conn.lanNoAddress')} /></div>
            <Button variant="outline" className={copied === 'lanUrl' ? 'cx-copied' : undefined} disabled={busy || !lanUrl}
              onClick={() => void copy('lanUrl', lanUrl, t('conn.copied'))}>{copied === 'lanUrl' ? <Check size={14} /> : <Copy size={14} />}{t('conn.copy')}</Button>
          </div>
          {otherAddresses.length > 0 && <p className="footnote">{t.format('conn.lanAlso', { list: otherAddresses.join('  ·  ') })}</p>}
        </div>
        <div className="connection-lan-key">
          <label className="field-label" htmlFor="connection-lan-key">{t('conn.lanKey')}</label>
          <div className="copy-field">
            <div className={`cx-field${lanKeyShown ? ' cx-revealed' : ''}`}><LockKeyhole size={14} /><input id="connection-lan-key" type={lanKeyShown ? 'text' : 'password'} readOnly value={lanKeyShown ? lanKey : ''} placeholder={t('conn.revealPlaceholder')} /></div>
            <Button variant="outline" disabled={busy} onClick={revealLanKey}>{lanKeyShown ? <EyeOff size={14} /> : <Eye size={14} />}{lanKeyShown ? t('conn.hideKey') : t('conn.showKey')}</Button>
            <Button variant="outline" className={copied === 'lanKey' ? 'cx-copied' : undefined} disabled={busy} onClick={copyLanKey}>{copied === 'lanKey' ? <Check size={14} /> : <Copy size={14} />}{t('conn.copy')}</Button>
          </div>
          <p className="footnote">{t('conn.lanKeyHint')}</p>
          <Button variant="outline" className="cx-danger-btn" disabled={busy} onClick={rotateLanKey}><RotateCcw size={15} />{t('conn.lanRotate')}</Button>
        </div>
      </>}
    </Card>}
    <Card className="connection-card connection-danger"><div className="connection-card-heading"><span className="cx-icon cx-icon-danger"><ShieldAlert size={16} /></span><div><h2>{t('conn.rotateTitle')}</h2><p>{t('conn.rotateSub')}</p></div></div>
      <Button variant="outline" className="cx-danger-btn" disabled={busy} onClick={rotate}><RotateCcw size={15} />{t('conn.rotate')}</Button></Card>
  </div>
}
