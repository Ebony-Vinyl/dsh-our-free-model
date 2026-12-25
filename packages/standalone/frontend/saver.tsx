import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, CircleAlert, Gauge, LoaderCircle, MessageSquareText, RefreshCw, Scissors, Sparkles, Wrench, Zap } from './system/icons'
import { Badge, Button, Card, Input, Switch } from './components/ui'
import { t, numLocale } from './i18n.mjs'
import { formatNumber } from './format.mjs'
import type { Host } from './types'
import './saver.css'

interface SaverSavings {
  bytesBefore: number
  bytesAfter: number
  saved: number
  blocks: number
  calls: number
  promptCalls: number
  percent: number
  summary?: string
}

interface SaverSettings {
  enabled: boolean
  rtk: boolean
  prompts: { caveman: string; ponytail: string }
  cavemanLevels: string[]
  ponytailLevels: string[]
  headroom: { enabled: boolean; url: string; timeoutMs: number; compressUserMessages: boolean }
  savings?: SaverSavings
}

interface LocalSettings {
  enabled: boolean
  quota: boolean
  prefix: boolean
  title: boolean
  suggestion: boolean
  filepath: boolean
}

const number = (value: number) => formatNumber(Number.isFinite(value) ? value : 0, numLocale())
const levelKey = (level: string) => level === 'wenyan-lite' ? 'wenyanLite' : level === 'wenyan-ultra' ? 'wenyanUltra' : level
const levelLabel = (level: string) => t(`saver.level.${levelKey(level)}`)

function LevelPicker({ levels, value, disabled, onChange }: {
  levels: string[]; value: string; disabled: boolean; onChange(level: string): void
}) {
  return <div className="saver-levels" role="group">
    {levels.map(level => <button key={level} type="button" disabled={disabled} aria-pressed={level === value}
      className={`saver-level${level === value ? ' is-active' : ''}`}
      onClick={() => { if (level !== value) onChange(level) }}>{levelLabel(level)}</button>)}
  </div>
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: 'accent' }) {
  return <div className={`saver-metric${tone ? ` saver-metric-${tone}` : ''}`}><span>{label}</span><strong>{value}</strong></div>
}

export function Saver({ host, active }: { host: Host; active: boolean }) {
  const [saver, setSaver] = useState<SaverSettings>()
  const [local, setLocal] = useState<LocalSettings>()
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<{ ok: boolean; message?: string } | null>(null)
  const [headroomUrl, setHeadroomUrl] = useState('')
  const [headroomTimeout, setHeadroomTimeout] = useState('3000')
  const generation = useRef(0)
  const load = useCallback(async (manual = false) => {
    const current = ++generation.current
    if (manual) setRefreshing(true)
    else setLoading(true)
    setError('')
    try {
      const [nextSaver, nextLocal] = await Promise.all([
        host.request<SaverSettings>('/token-saver'),
        host.request<LocalSettings>('/local-optimize'),
      ])
      if (current !== generation.current) return
      setSaver(nextSaver)
      setLocal(nextLocal)
      setHeadroomUrl(nextSaver.headroom?.url ?? '')
      setHeadroomTimeout(String(nextSaver.headroom?.timeoutMs ?? 3000))
    } catch (reason) {
      if (current === generation.current) setError(reason instanceof Error ? reason.message : t('saver.loadFailed'))
    } finally {
      if (current === generation.current) { setLoading(false); setRefreshing(false) }
    }
  }, [host])
  useEffect(() => {
    if (!active) { generation.current++; return }
    void load()
    return () => { generation.current++ }
  }, [active, load])
  if (!active) return null
  const write = async (kind: string, action: () => Promise<void>) => {
    if (busy) return
    setBusy(kind); setError(''); setNotice('')
    try {
      await action()
      setNotice(t('saver.savedBody'))
      await host.refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('saver.failed'))
    } finally {
      setBusy('')
    }
  }
  const saveSaver = (patch: Record<string, unknown>) => void write('saver', async () => {
    const answer = await host.request<{ tokenSaver: SaverSettings }>('/token-saver', patch)
    setSaver(current => current ? { ...answer.tokenSaver, savings: current.savings } : { ...answer.tokenSaver })
  })
  const saveLocal = (patch: Partial<LocalSettings>) => void write('local', async () => {
    const answer = await host.request<{ localOptimize: LocalSettings }>('/local-optimize', patch)
    setLocal(answer.localOptimize)
  })
  const commitHeadroomUrl = () => {
    if (!saver || busy) return
    const value = headroomUrl.trim()
    if (value === (saver.headroom?.url ?? '')) return
    saveSaver({ headroom: { url: value } })
  }
  const commitHeadroomTimeout = () => {
    if (!saver || busy) return
    const value = Number(headroomTimeout)
    if (!Number.isInteger(value) || value < 1 || value > 60000) {
      setNotice('')
      setError(t('saver.headroomTimeoutError'))
      return
    }
    if (value === (saver.headroom?.timeoutMs ?? 3000)) return
    saveSaver({ headroom: { timeoutMs: value } })
  }
  const testHeadroom = async () => {
    if (probing || busy) return
    setProbing(true); setProbe(null)
    try {
      const result = await host.request<{ ok: boolean; message?: string }>('/token-saver/headroom-test', { url: headroomUrl.trim() })
      setProbe(result)
    } catch (reason) {
      setProbe({ ok: false, message: reason instanceof Error ? reason.message : t('saver.failed') })
    } finally {
      setProbing(false)
    }
  }
  if (loading && !saver) return <div className="saver-page saver-loading" data-testid="saver-loading">
    <LoaderCircle className="spinning" size={18} /><span>{t('ui.loading')}</span>
  </div>
  if (error && !saver) return <div className="saver-page saver-error" role="alert">
    <CircleAlert size={18} /><div><strong>{t('saver.loadFailed')}</strong><p>{error}</p></div>
    <Button variant="outline" onClick={() => { void load() }}><RefreshCw size={14} />{t('saver.retry')}</Button>
  </div>
  if (!saver || !local) return null
  const savings = saver.savings
  const hasSavings = savings !== undefined && savings.bytesBefore > 0
  const localRows: { key: keyof Pick<LocalSettings, 'quota' | 'prefix' | 'title' | 'suggestion' | 'filepath'>; label: string; hint: string }[] = [
    { key: 'quota', label: t('saver.local.quota'), hint: t('saver.local.quotaHint') },
    { key: 'prefix', label: t('saver.local.prefix'), hint: t('saver.local.prefixHint') },
    { key: 'title', label: t('saver.local.title'), hint: t('saver.local.titleHint') },
    { key: 'suggestion', label: t('saver.local.suggestion'), hint: t('saver.local.suggestionHint') },
    { key: 'filepath', label: t('saver.local.filepath'), hint: t('saver.local.filepathHint') },
  ]
  return <div className="saver-page" data-testid="saver-ready">
    <header className="dashboard-heading">
      <div><div className="heading-eyebrow">WORKSPACE / TOKEN SAVERS</div><h1>{t('saver.title')}</h1><p>{t('saver.sub')}</p></div>
      <Button variant="outline" disabled={refreshing} onClick={() => { void load(true) }}>
        <RefreshCw size={15} className={refreshing ? 'spinning' : ''} />{refreshing ? t('saver.updating') : t('saver.refresh')}
      </Button>
    </header>
    {notice && <p className="saver-feedback" role="status"><Sparkles size={15} />{notice}</p>}
    {error && <p className="saver-alert" role="alert"><CircleAlert size={15} />{error}</p>}
    <Card className="saver-card saver-master-card">
      <div className="saver-card-heading"><span className="saver-icon"><Zap size={16} /></span>
        <div><h2>{t('saver.master')}</h2><p>{t('saver.masterHint')}</p></div>
        <Badge tone={saver.enabled === false ? 'neutral' : 'success'} dot>{saver.enabled === false ? t('saver.stateOff') : t('saver.stateOn')}</Badge>
      </div>
      <div className="saver-switch-row">
        <span>{t('saver.master')}</span>
        <Switch checked={saver.enabled !== false} disabled={busy !== ''} aria-label={t('saver.master')}
          onCheckedChange={next => saveSaver({ enabled: next })} />
      </div>
    </Card>
    <Card className="saver-card saver-savings-card" data-testid="saver-savings">
      <div className="saver-card-heading"><span className="saver-icon"><Gauge size={16} /></span>
        <div><h2>{t('saver.dashTitle')}</h2><p>{t('saver.dashHint')}</p></div>
      </div>
      {hasSavings && savings ? <>
        <div className="saver-metrics">
          <Metric label={t('saver.bytesBefore')} value={`${number(savings.bytesBefore)} B`} />
          <Metric label={t('saver.bytesAfter')} value={`${number(savings.bytesAfter)} B`} />
          <Metric label={t('saver.bytesSaved')} value={`${number(savings.saved)} B`} tone="accent" />
          <Metric label={t('saver.percent')} value={`${number(savings.percent)}%`} tone="accent" />
          <Metric label={t('saver.blocks')} value={number(savings.blocks)} />
          <Metric label={t('saver.calls')} value={number(savings.calls)} />
          <Metric label={t('saver.promptCalls')} value={number(savings.promptCalls)} />
        </div>
        <div className="saver-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.max(0, Math.min(100, savings.percent))} aria-label={t('saver.percent')}>
          <i style={{ width: `${Math.max(0, Math.min(100, savings.percent))}%` }} />
        </div>
        {savings.summary && <p className="saver-note">{t('saver.report')} · {savings.summary}</p>}
      </> : <p className="saver-empty">{t('saver.noData')}</p>}
    </Card>
    <div className="saver-grid">
      <Card className="saver-card">
        <div className="saver-card-heading"><span className="saver-icon"><MessageSquareText size={16} /></span>
          <div><h2>{t('saver.promptTitle')}</h2><p>{t('saver.promptHint')}</p></div>
        </div>
        <div className="saver-field">
          <div><strong>{t('saver.caveman')}</strong><p>{t('saver.cavemanWhat')}</p></div>
          <LevelPicker levels={saver.cavemanLevels} value={saver.prompts.caveman} disabled={busy !== ''}
            onChange={level => saveSaver({ prompts: { caveman: level } })} />
        </div>
        <div className="saver-field">
          <div><strong>{t('saver.ponytail')}</strong><p>{t('saver.ponytailWhat')}</p></div>
          <LevelPicker levels={saver.ponytailLevels} value={saver.prompts.ponytail} disabled={busy !== ''}
            onChange={level => saveSaver({ prompts: { ponytail: level } })} />
        </div>
        <p className="saver-note saver-warn">{t('saver.voiceWarn')}</p>
      </Card>
      <Card className="saver-card">
        <div className="saver-card-heading"><span className="saver-icon"><Wrench size={16} /></span>
          <div><h2>{t('saver.rtk')}</h2><p>{t('saver.rtkWhat')}</p></div>
        </div>
        <div className="saver-switch-row">
          <span>{t('saver.rtk')}</span>
          <Switch checked={saver.rtk === true} disabled={busy !== ''} aria-label={t('saver.rtk')}
            onCheckedChange={next => saveSaver({ rtk: next })} />
        </div>
        <p className="saver-note">{t('saver.rtkSafety')}</p>
      </Card>
      <Card className="saver-card saver-headroom-card" data-testid="saver-headroom">
        <div className="saver-card-heading"><span className="saver-icon"><Scissors size={16} /></span>
          <div><h2>{t('saver.headroomTitle')}</h2><p>{t('saver.headroomWhat')}</p></div>
        </div>
        <div className="saver-switch-row">
          <span>{t('saver.headroom')}</span>
          <Switch checked={saver.headroom?.enabled === true} disabled={busy !== ''} aria-label={t('saver.headroom')}
            onCheckedChange={next => saveSaver({ headroom: { enabled: next } })} />
        </div>
        <div className="saver-inline-status">
          <Badge tone={probe === null ? 'neutral' : probe.ok ? 'success' : 'warning'} dot>
            {probing ? t('saver.headroomTesting') : probe === null ? t('saver.headroomUntested') : probe.ok ? t('saver.headroomOk') : t('saver.headroomFailed')}
          </Badge>
          <Button variant="outline" size="sm" disabled={busy !== '' || probing} onClick={() => { void testHeadroom() }}>
            {probing ? <LoaderCircle size={14} className="spinning" /> : <Activity size={14} />}{probing ? t('saver.headroomTesting') : t('saver.headroomTest')}
          </Button>
        </div>
        {probe?.message && <p className="saver-note" role="status">{probe.message}</p>}
        <div className="saver-input-grid">
          <label className="saver-input"><span>{t('saver.headroomUrl')}</span>
            <Input type="url" value={headroomUrl} placeholder={t('saver.headroomUrlPlaceholder')} disabled={busy !== ''}
              onChange={event => setHeadroomUrl(event.target.value)} onBlur={commitHeadroomUrl} />
          </label>
          <label className="saver-input"><span>{t('saver.headroomTimeout')}</span>
            <Input inputMode="numeric" value={headroomTimeout} disabled={busy !== ''}
              onChange={event => setHeadroomTimeout(event.target.value.replace(/[^\d]/g, ''))} onBlur={commitHeadroomTimeout} />
          </label>
        </div>
        <div className="saver-switch-row saver-switch-sub">
          <div><strong>{t('saver.headroomUsers')}</strong><p>{t('saver.headroomUsersHint')}</p></div>
          <Switch checked={saver.headroom?.compressUserMessages === true} disabled={busy !== ''} aria-label={t('saver.headroomUsers')}
            onCheckedChange={next => saveSaver({ headroom: { compressUserMessages: next } })} />
        </div>
      </Card>
      <Card className="saver-card saver-local-card" data-testid="saver-local">
        <div className="saver-card-heading"><span className="saver-icon"><Sparkles size={16} /></span>
          <div><h2>{t('saver.localTitle')}</h2><p>{t('saver.localHint')}</p></div>
        </div>
        <div className="saver-switch-row">
          <span>{t('saver.local.enabled')}</span>
          <Switch checked={local.enabled !== false} disabled={busy !== ''} aria-label={t('saver.local.enabled')}
            onCheckedChange={next => saveLocal({ enabled: next })} />
        </div>
        <div className="saver-local-list">
          {localRows.map(row => <div className="saver-local-row" key={row.key}>
            <div><strong>{row.label}</strong><p>{row.hint}</p></div>
            <Switch checked={local[row.key] !== false} disabled={busy !== '' || local.enabled === false} aria-label={row.label}
              onCheckedChange={next => saveLocal({ [row.key]: next })} />
          </div>)}
        </div>
      </Card>
    </div>
    <p className="saver-footnote">{t('saver.dashHint')}</p>
  </div>
}
