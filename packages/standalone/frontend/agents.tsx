import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Blocks, Bot, Check, ChevronDown, ChevronUp, CircleAlert, Clock3, FileJson, FolderSearch, KeyRound, Monitor, Network, Play, Plus, RefreshCw, Save, Search, Square, Terminal, Trash2, Upload, WandSparkles } from './system/icons'
import { Badge, Button, Input, Switch } from './components/ui'
import { ProviderIcon } from './components/provider-icon'
import { WorkbenchDialog } from './components/workbench-dialog'
import { AgentGraph, useAgentGraphSummary } from './agent-graph'
import { CliPlanDialog } from './cli-plan-dialog'
import { failureMessage, management, useManagementResource } from './management'
import { getLocale, t, numLocale } from './i18n.mjs'
import { useReveal } from './motion/hooks'
import { renderHealth } from './health'
import { forecastText } from './health-data.mjs'
import { displayModelName, isEacModels } from './eac-models'
import type { AccountHealth, Host, Model, QuotaEstimate } from './types'
import type { WorkflowModel } from './workflows/types'

export type ClientCatalog = {
  catalog: Pick<Model, 'id' | 'name' | 'routable' | 'hiddenByUser' | 'hiddenByGroup' | 'hiddenByLane' | 'hiddenByAllowlist'>[]
}

interface Client {
  id: string; name: string; kind: 'cli' | 'desktop' | 'adapter'; installed: boolean
  executable: string; cwd: string; model: string; mode: 'gateway' | 'native'
  modelPaused?: boolean; running?: boolean; lastLaunchedAt?: number; error?: string; nativeOnly?: boolean
  adapter?: boolean; connected?: boolean; config?: string
}
interface QuotaWindow {
  name: string; kind?: string; windowSeconds?: number; usedPercent?: number; remainingPercent?: number
  resetsAt?: number | string; limit?: number; remaining?: number
}
interface Account {
  health?: AccountHealth | null
  forecast?: QuotaEstimate | null
  id: string; provider: string; label: string; enabled: boolean; plan?: string; models: string[]
  quota?: { windows: QuotaWindow[]; fetchedAt?: number; checkedAt?: string; error?: string; state?: string; status?: string; plan?: string }
}
interface Workbench { clients: Client[]; accounts: Account[] }
interface Candidate { provider: string; label: string; available: boolean }
const splitModels = (text: string) => [...new Set(text.split(/[\n,]+/).map(value => value.trim()).filter(Boolean))]
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const dateLabel = (value?: number | string) => {
  if (value === undefined || value === '') return ''
  const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value)
  return Number.isNaN(date.valueOf()) ? '' : date.toLocaleString(numLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function ClientRow({ client, summary, index, onChanged, mcpConfigured, mcpBusy, onPlan, onToggleMcp }: {
  client: Client; summary: ClientCatalog; index: number; onChanged(): Promise<void>
  mcpConfigured: boolean; mcpBusy: boolean; onPlan(client: Client): void; onToggleMcp(client: Client, enabled: boolean): void
}) {
  const [expanded, setExpanded] = useState(false)
  const [executable, setExecutable] = useState(client.executable)
  const [cwd, setCwd] = useState(client.cwd)
  const [model, setModel] = useState(client.model)
  const [mode, setMode] = useState(client.mode)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const live = useRef(true)
  const lock = useRef(false)
  useEffect(() => () => { live.current = false }, [])
  const availableModels = useMemo(() => summary.catalog.filter(row =>
    !isEacModels(row) && row.routable && !row.hiddenByUser && !row.hiddenByGroup && !row.hiddenByLane && !row.hiddenByAllowlist,
  ), [summary.catalog])
  const paused = isEacModels({ id: model }) || (client.modelPaused && model === client.model)
  const dirty = executable !== client.executable || cwd !== client.cwd || model !== client.model || mode !== client.mode
  const supportsPlan = client.kind === 'cli' && ['codex', 'claude', 'gemini'].includes(client.id)
  // 接入开关：magpie 的 agent 行只表达"是否接入"，落盘仍走同一个保存接口。
  // 关闭时不删配置，只把模型清空 —— 用户重新打开不需要再选一遍。
  const attached = client.mode === 'gateway' && !!client.model
  const gatewayModel = availableModels.find(row => row.id === model)?.id ?? availableModels[0]?.id
  const toggle = async (next: boolean) => {
    if (lock.current) return
    lock.current = true; setBusy('attach'); setError(''); setStatus('')
    try {
      const saved = await management<Client>('/workbench/clients/save', {
        id: client.id,
        ...(next ? { mode: 'gateway', model: gatewayModel } : { model: '' }),
      })
      if (live.current) {
        setMode(saved.mode)
        setModel(saved.model)
        setStatus(next ? t('ag.attached') : t('ag.detached'))
        await onChanged()
      }
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy('') }
  }
  const run = async (action: 'save' | 'launch' | 'stop') => {
    if (lock.current) return
    lock.current = true; setBusy(action); setError(''); setStatus('')
    try {
      if (action !== 'stop' && (dirty || action === 'save')) {
        if (!executable.trim()) throw new Error(t('ag.pathRequired'))
        await management('/workbench/clients/save', { id: client.id, executable: executable.trim(), cwd: cwd.trim(), model, mode })
      }
      if (action !== 'save') await management(`/workbench/clients/${action}`, { id: client.id })
      if (live.current) {
        setStatus(action === 'launch' ? t('ag.launchRequested') : action === 'stop' ? t('ag.stopped') : t('ag.saved'))
        await onChanged()
      }
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy('') }
  }
  return <div className="wb-client" data-running={client.running ? 'true' : undefined} style={{ '--i': String(index) } as React.CSSProperties}>
    <div className="wb-client-row">
      <span className={`wb-app-icon ${client.kind === 'desktop' ? 'is-green' : ''}`}><ProviderIcon id={client.id} name={client.name} /></span>
      <div className="wb-client-name"><strong>{client.name}</strong><small>{client.kind === 'desktop' ? t('ag.desktopApp') : t('ag.cliClient')}<span> · </span>{client.running ? t('ag.running') : client.installed ? t('ag.detected') : t('ag.notDetected')}</small></div>
      <label className="wb-model-select"><span className="wb-sr-only">{t.format('ag.modelFor', { name: client.name })}</span><select value={model} disabled={!!busy || client.running || client.nativeOnly} onChange={event => { setModel(event.target.value); setStatus('') }}>
        <option value="">{mode === 'gateway' ? t('ag.selectGatewayModel') : t('ag.defaultModel')}</option>
        {model && !availableModels.some(row => row.id === model) && <option value={model} disabled={paused}>
          {paused ? t('lh.eacModels.maintenance') : t.format('ag.currentConfig', { model: displayModelName(model) })}
        </option>}
        {availableModels.map(row => <option key={row.id} value={row.id}>{displayModelName(row.name || row.id)}</option>)}
      </select></label>
      <Badge tone={client.running ? 'success' : 'neutral'} dot={!!client.running}>{client.running ? t('ag.running') : mode === 'gateway' ? t('ag.thirdPartyApi') : t('ag.nativeConfig')}</Badge>
      <div className="wb-client-actions">
        {supportsPlan && <Button variant="outline" className="wb-plan-trigger" title={t('ag.planTitle')} aria-label={t.format('ag.planTitle')} disabled={!!busy || !client.installed} onClick={() => onPlan(client)}><WandSparkles size={13} /><span>{t('ag.plan')}</span></Button>}
        {supportsPlan && <Button variant="ghost" className={`wb-mcp-trigger${mcpConfigured ? ' is-on' : ''}`} aria-pressed={mcpConfigured} title={client.running ? t('ag.planMcpNeedStop') : mcpConfigured ? t('ag.mcpDisable') : t('ag.mcpEnable')} aria-label={mcpConfigured ? t('ag.mcpDisable') : t('ag.mcpEnable')} disabled={!!busy || mcpBusy || !client.installed || !!client.running} busy={mcpBusy} onClick={() => onToggleMcp(client, !mcpConfigured)}><Blocks size={13} /><span>{t('ag.mcpShort')}</span><i aria-hidden="true" /></Button>}
        <Button variant="ghost" title={t.format('ag.launchSettings', { name: client.name })} aria-label={t.format('ag.launchSettings', { name: client.name })} aria-expanded={expanded} disabled={!!busy} onClick={() => setExpanded(!expanded)}>{expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</Button>
        {client.running ? <Button variant="outline" disabled={!!busy} busy={busy === 'stop'} onClick={() => void run('stop')}><Square size={13} />{t('ag.stop')}</Button>
          : <Button disabled={!!busy || !executable.trim() || (mode === 'gateway' && (!model || paused))} busy={busy === 'launch'} onClick={() => void run('launch')}><Play size={14} />{t('ag.start')}</Button>}
        <Switch checked={attached} aria-label={t.format('ag.attachGateway', { name: client.name })} disabled={!!busy || client.running || client.nativeOnly || (!attached && !gatewayModel)} onCheckedChange={next => void toggle(next)} />
      </div>
    </div>
    {expanded && <form className="wb-client-settings" onSubmit={event => { event.preventDefault(); void run('save') }}>
      {/* 参照 magpie 的 agent 行：主界面只表达"接入/不接入"与用哪个模型；
          可执行文件、工作目录这类环境细节收进展开区。
          检测到的路径只读展示 —— 它是自动探测的结果，不是要用户填的字段；
          只有确实需要覆盖时才用"手动指定路径"输入。 */}
      <div className="wb-client-detected">
        <span>{t('ag.executable')}</span>
        <code title={client.executable || t('ag.notDetected')}>{client.executable || t('ag.notDetectedManual')}</code>
      </div>
      <label>{t('ag.manualPath')}<Input value={executable} disabled={!!busy || client.running} placeholder={t('ag.manualPathPlaceholder')} onChange={event => setExecutable(event.target.value)} /></label>
      <label>{t('ag.cwd')}<Input value={cwd} disabled={!!busy || client.running} placeholder={t('ag.cwdPlaceholder')} onChange={event => setCwd(event.target.value)} /></label>
      <label>{t('ag.accessMode')}<select value={mode} disabled={!!busy || client.running || client.nativeOnly} onChange={event => setMode(event.target.value as Client['mode'])}><option value="gateway">{t('ag.gatewayMode')}</option><option value="native">{t('ag.nativeMode')}</option></select></label>
      <Button type="submit" variant="outline" busy={busy === 'save'} disabled={!!busy || !dirty || !!client.running}><Save size={14} />{t('action.save')}</Button>
      {client.lastLaunchedAt && <small className="wb-client-last">{t.format('ag.lastLaunched', { time: dateLabel(client.lastLaunchedAt) })}</small>}
    </form>}
    {(error || client.error) && <p className="wb-row-feedback wb-error" role="alert"><CircleAlert size={14} />{error || client.error}</p>}
    {status && <p className="wb-row-feedback wb-status" role="status"><Check size={14} />{status}</p>}
  </div>
}

function AdapterRow({ client, availableModels, onChanged }: {
  client: Client; availableModels: ClientCatalog['catalog']; onChanged(): Promise<void>
}) {
  const [model, setModel] = useState(client.model || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  useEffect(() => { setModel(client.model || '') }, [client.model])
  const fallback = availableModels[0]?.id ?? ''
  const toggle = async (next: boolean) => {
    if (busy) return
    setBusy(true); setError(''); setStatus('')
    try {
      if (next) {
        const chosen = model || fallback
        if (!chosen) throw new Error(t('ag.selectGatewayModel'))
        await management('/workbench/clients/save', { id: client.id, model: chosen })
        await management('/workbench/adapters/connect', { id: client.id })
        setStatus(t('ag.attached'))
      } else {
        await management('/workbench/adapters/disconnect', { id: client.id })
        setStatus(t('ag.detached'))
      }
      await onChanged()
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy(false) }
  }
  return <div className="wb-client" style={{ '--i': '0' } as React.CSSProperties}>
    <div className="wb-client-row">
      <span className="wb-app-icon is-green"><ProviderIcon id={client.id.replace(/^adapter:/, '')} name={client.name} /></span>
      <div className="wb-client-name"><strong>{client.name}</strong><small>{client.connected ? t('ag.attached') : client.installed ? t('ag.detected') : t('ag.notDetected')}{client.config ? <span> · {client.config}</span> : null}</small></div>
      <label className="wb-model-select"><span className="wb-sr-only">{t.format('ag.modelFor', { name: client.name })}</span>
        <select value={model} disabled={busy || client.connected} onChange={event => { setModel(event.target.value); setStatus('') }}>
          <option value="">{t('ag.selectGatewayModel')}</option>
          {model && !availableModels.some(row => row.id === model) && <option value={model}>{displayModelName(model)}</option>}
          {availableModels.map(row => <option key={row.id} value={row.id}>{displayModelName(row.name || row.id)}</option>)}
        </select></label>
      <Badge tone={client.connected ? 'success' : 'neutral'} dot={client.connected}>{client.connected ? t('ag.attached') : t('ag.detached')}</Badge>
      <div className="wb-client-actions">
        <Switch checked={client.connected === true} aria-label={t.format('ag.attachGateway', { name: client.name })} disabled={busy || (!client.connected && !model && !fallback)} onCheckedChange={next => void toggle(next)} />
      </div>
    </div>
    {error && <p className="wb-row-feedback wb-error" role="alert"><CircleAlert size={14} />{error}</p>}
    {status && !error && <p className="wb-row-feedback wb-status" role="status"><Check size={14} />{status}</p>}
  </div>
}

function QuotaMeter({ title, window }: { title: string; window?: QuotaWindow }) {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
  const used = finite(window?.usedPercent) ? window.usedPercent
    : finite(window?.remainingPercent) ? 100 - window.remainingPercent
      : finite(window?.remaining) && finite(window?.limit) && window.limit > 0 ? 100 * (1 - window.remaining / window.limit) : undefined
  const clamped = used === undefined ? undefined : Math.min(100, Math.max(0, used))
  return <div className="wb-quota">
    <div><span>{title}</span><strong>{clamped === undefined ? t('action.unknown') : t.format('ag.usedPercent', { percent: Math.round(clamped) })}</strong></div>
    {clamped === undefined ? <div className="wb-quota-track is-unknown" aria-label={t.format('ag.quotaUnknownAria', { title })} />
      : <div className="wb-quota-track" role="progressbar" aria-label={t.format('ag.quotaUsedAria', { title })} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)}><span className={clamped >= 90 ? 'is-low' : clamped >= 70 ? 'is-warn' : ''} style={{ width: `${clamped}%` }} /></div>}
    <small>{window?.resetsAt && dateLabel(window.resetsAt) ? t.format('ag.resetsAt', { time: dateLabel(window.resetsAt) }) : t('ag.resetUnknown')}</small>
  </div>
}

function ImportSubscription({ candidates, onClose, onSaved }: { candidates: Candidate[]; onClose(): void; onSaved(): Promise<void> }) {
  const [tab, setTab] = useState<'api' | 'json' | 'file'>('api')
  const [provider, setProvider] = useState('api')
  const [label, setLabel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [json, setJson] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [models, setModels] = useState('')
  const [format, setFormat] = useState('openai-chat')
  const [quotaOnly, setQuotaOnly] = useState(false)
  const [filename, setFilename] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const fileValue = useRef<Record<string, unknown> | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement>(null)
  const live = useRef(true)
  const fileSequence = useRef(0)
  useEffect(() => () => { live.current = false; fileSequence.current++; fileValue.current = undefined }, [])
  const clear = () => { setApiKey(''); setJson(''); setFilename(''); fileValue.current = undefined; if (fileInput.current) fileInput.current.value = '' }
  const chooseTab = (value: typeof tab) => { clear(); fileSequence.current++; setTab(value); setProvider(value === 'api' ? 'api' : 'codex'); setError('') }
  const readFile = async (file?: File) => {
    const sequence = ++fileSequence.current
    setError(''); setFilename(''); fileValue.current = undefined
    if (!file) return
    if (file.size > 768 * 1024) { setError(t('ag.fileTooBig')); return }
    try {
      const value: unknown = JSON.parse(await file.text())
      if (!object(value)) throw new Error()
      if (live.current && sequence === fileSequence.current) { fileValue.current = value; setFilename(file.name) }
    } catch { if (live.current && sequence === fileSequence.current) setError(t('ag.invalidJsonFile')) }
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError('')
    let credentials: Record<string, unknown>
    let payload: Record<string, unknown> = {}
    if (tab === 'api') {
      if (!apiKey.trim()) { setError(t('ag.apiKeyRequired')); return }
      credentials = { apiKey: apiKey.trim() }
    } else {
      let parsed: unknown
      try { parsed = tab === 'file' ? fileValue.current : JSON.parse(json) } catch { setError(t('ag.invalidJson')); return }
      if (!object(parsed)) { setError(tab === 'file' ? t('ag.pickFileFirst') : t('ag.credentialsObject')); return }
      credentials = object(parsed.credentials) ? parsed.credentials : parsed
      if (object(parsed.credentials)) {
        if (typeof parsed.provider === 'string') payload.provider = parsed.provider
        if (typeof parsed.label === 'string') payload.label = parsed.label
        if (typeof parsed.baseUrl === 'string') payload.baseUrl = parsed.baseUrl
        if (typeof parsed.format === 'string') payload.format = parsed.format
        if (Array.isArray(parsed.models) && parsed.models.every(value => typeof value === 'string')) payload.models = parsed.models
      }
    }
    if (!Object.keys(credentials).length) { setError(t('ag.emptyCredentials')); return }
    const actualProvider = typeof payload.provider === 'string' ? payload.provider : provider.trim()
    if (!['codex', 'claude', 'gemini', 'api'].includes(actualProvider)) { setError(t('ag.unsupportedProvider')); return }
    const actualUrl = actualProvider === 'api' ? baseUrl.trim() || (typeof payload.baseUrl === 'string' ? payload.baseUrl : '') : ''
    if (actualProvider === 'api' && !actualUrl) { setError(t('ag.apiUrlRequired')); return }
    if (actualUrl) {
      try { const url = new URL(actualUrl); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error() }
      catch { setError(t('ag.invalidUrl')); return }
    }
    payload = {
      provider: actualProvider, ...(label.trim() ? { label: label.trim() } : {}),
      ...payload, ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      ...(models.trim() ? { models: splitModels(models) } : {}), credentials,
    }
    if (actualProvider === 'api') { payload.baseUrl = actualUrl; payload.format = payload.format ?? format }
    else { delete payload.baseUrl; delete payload.format }
    if (quotaOnly) payload.models = []
    else if (!Array.isArray(payload.models) || payload.models.length === 0) { setError(t('ag.modelIdRequired')); return }
    if (!payload.provider) { setError(t('ag.providerIdRequired')); return }
    setBusy(true)
    try {
      await management('/subscriptions/import', payload)
      if (!live.current) return
      clear(); await onSaved(); onClose()
    } catch { if (live.current) setError(t('ag.importFailed')) }
    finally { if (live.current) setBusy(false) }
  }
  return <WorkbenchDialog title={t('ag.importSub')} onClose={() => { clear(); onClose() }} busy={busy}>
    <form className="wb-form" onSubmit={event => void submit(event)}>
      <div className="wb-segments wb-import-tabs" aria-label={t('ag.importTabsAria')}>
        {([['api', 'API Key', KeyRound], ['json', t('ag.jsonCredentials'), FileJson], ['file', t('ag.jsonFile'), Upload]] as const).map(([id, name, Icon]) => <button key={id} type="button" aria-pressed={tab === id} disabled={busy} onClick={() => chooseTab(id)}><Icon size={14} />{name}</button>)}
      </div>
      <div className="wb-form-grid"><label>{t('ag.provider')}<select required value={provider} disabled={busy || tab === 'api'} onChange={event => setProvider(event.target.value)}><option value="api">{t('ag.apiOption')}</option><option value="codex">{t('ag.codexSub')}</option><option value="claude">{t('ag.claudeSub')}</option><option value="gemini">{t('ag.geminiSub')}</option></select></label>
        <label>{t('ag.accountName')}<Input value={label} disabled={busy} placeholder={t('ag.optional')} onChange={event => setLabel(event.target.value)} /></label></div>
      {tab === 'api' && <label>API Key<Input type="password" autoComplete="new-password" spellCheck={false} required value={apiKey} disabled={busy} onChange={event => setApiKey(event.target.value)} /></label>}
      {tab === 'json' && <label>{t('ag.credentialsJson')}<textarea rows={6} spellCheck={false} autoComplete="off" required value={json} disabled={busy} onChange={event => setJson(event.target.value)} /></label>}
      {tab === 'file' && <label className="wb-file"><Upload size={22} /><span>{filename || t('ag.pickJsonFile')}</span><input ref={fileInput} type="file" accept=".json,application/json" disabled={busy} aria-label={t('ag.chooseJsonFile')} onChange={event => void readFile(event.target.files?.[0])} /></label>}
      {provider === 'api' && <label>{t('ag.apiUrl')}<Input type="url" value={baseUrl} disabled={busy} placeholder="https://api.example.com/v1" onChange={event => setBaseUrl(event.target.value)} /></label>}
      <div className="wb-form-grid">{provider === 'api' && <label>{t('ag.protocol')}<select value={format} disabled={busy} onChange={event => setFormat(event.target.value)}><option value="openai-chat">OpenAI Chat</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Messages</option></select></label>}
        <label>{t('ag.modelIds')}<Input value={models} disabled={busy || quotaOnly} placeholder={t('ag.commaSeparated')} onChange={event => setModels(event.target.value)} /></label></div>
      <label className="wb-checkbox"><input type="checkbox" checked={quotaOnly} disabled={busy} onChange={event => setQuotaOnly(event.target.checked)} /><span>{t('ag.quotaOnlyOption')}</span></label>
      {error && <p className="wb-error" role="alert"><CircleAlert size={15} />{error}</p>}
      <div className="wb-form-actions"><Button variant="outline" disabled={busy} onClick={() => { clear(); onClose() }}>{t('action.cancel')}</Button><Button type="submit" busy={busy}><Upload size={15} />{t('ag.importSub')}</Button></div>
    </form>
  </WorkbenchDialog>
}

export function Agents({ summary, active, host, subscriptionsInHost = false }: {
  summary: ClientCatalog; active: boolean; host: Host; subscriptionsInHost?: boolean
}) {
  const L = (zh: string, en: string) => getLocale() === 'en' ? en : zh
  const workbench = useManagementResource<Workbench>('/workbench', active)
  const subscriptions = useManagementResource<{ accounts: Account[] }>('/subscriptions', active && !subscriptionsInHost)
  const mcp = useManagementResource<{ clients: { clientId: string; configured: boolean }[] }>('/local-hub/workflow-ai/agent-mcp', active)
  const [models, setModels] = useState<WorkflowModel[]>([])
  const [planClient, setPlanClient] = useState<Client | null>(null)
  const [mcpBusy, setMcpBusy] = useState('')
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [discoveryLoading, setDiscoveryLoading] = useState(false)
  const [discoveryError, setDiscoveryError] = useState('')
  const [discovered, setDiscovered] = useState(false)
  const discoveryController = useRef<AbortController | undefined>(undefined)
  const [importing, setImporting] = useState(false)
  const [local, setLocal] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [removing, setRemoving] = useState('')
  const [view, setView] = useState<'clients' | 'graph'>(() => {
    try {
      const open = sessionStorage.getItem('ofm-open-agent-graph') === '1'
      if (open) sessionStorage.removeItem('ofm-open-agent-graph')
      return open ? 'graph' : 'clients'
    } catch { return 'clients' }
  })
  const agentSummary = useAgentGraphSummary(active)
  const runningAgents = (agentSummary.counts?.running ?? 0) + (agentSummary.counts?.waiting ?? 0)
  const failedAgents = agentSummary.counts?.failed ?? 0
  const live = useRef(true)
  const lock = useRef(false)
  useEffect(() => () => { live.current = false }, [])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const openGraph = () => setView('graph')
    window.addEventListener('ofm:open-agent-graph', openGraph)
    return () => window.removeEventListener('ofm:open-agent-graph', openGraph)
  }, [])
  useEffect(() => () => { discoveryController.current?.abort() }, [active])
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    void management<{ models: WorkflowModel[] }>('/local-hub/workflow-models', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setModels(value?.models ?? []) })
      .catch(() => { /* Model discovery is best-effort; the dialog explains when empty. */ })
    return () => controller.abort()
  }, [active])
  const accounts = subscriptions.data?.accounts ?? workbench.data?.accounts ?? []
  const discover = async () => {
    if (!active || discoveryController.current) return
    const controller = new AbortController()
    discoveryController.current = controller
    setDiscoveryLoading(true); setDiscoveryError('')
    try {
      const result = await management<{ candidates: Candidate[] }>('/subscriptions/discover', undefined, controller.signal)
      if (!controller.signal.aborted && live.current) { setCandidates(result.candidates); setDiscovered(true) }
    } catch { if (!controller.signal.aborted && live.current) setDiscoveryError(t('ag.discoveryFailed')) }
    finally {
      discoveryController.current = undefined
      if (live.current) setDiscoveryLoading(false)
    }
  }
  const refresh = async () => {
    const requests: Promise<unknown>[] = [workbench.reload(), host.refresh(), mcp.reload()]
    if (!subscriptionsInHost) requests.push(subscriptions.reload())
    await Promise.all(requests)
  }
  const availableModels = summary.catalog.filter(row => !isEacModels(row) && row.routable && !row.hiddenByUser && !row.hiddenByGroup && !row.hiddenByLane && !row.hiddenByAllowlist)
  const mcpConfigured = (clientId: string) => mcp.data?.clients?.find(row => row.clientId === clientId)?.configured === true
  const configureMcp = async (client: Client, enabled: boolean) => {
    if (mcpBusy) return
    setMcpBusy(client.id); setError(''); setStatus('')
    try {
      if (enabled && (client.mode !== 'gateway' || !client.model) && !client.nativeOnly) {
        const usable = availableModels.some(row => row.id === client.model) ? client.model : ''
        const fallback = usable || availableModels[0]?.id || ''
        if (!fallback) throw new Error(t('ag.planNoModels'))
        await management('/workbench/clients/save', { id: client.id, mode: 'gateway', model: fallback })
      }
      await management('/local-hub/workflow-ai/agent-mcp', { clientId: client.id, enabled })
      if (live.current) setStatus(enabled ? t('ag.mcpConfiguredDone') : t('ag.mcpDisabledDone'))
      await Promise.all([mcp.reload(), workbench.reload()])
    } catch (reason) {
      if (live.current) setError(failureMessage(reason))
      throw reason
    } finally {
      if (live.current) setMcpBusy('')
    }
  }
  const openWorkflow = (workflowId: string) => {
    try {
      window.sessionStorage?.setItem('ofm-open-workflow', workflowId)
      window.sessionStorage?.setItem('ofm-open-workflow-view', 'tasks')
    } catch { /* Cross-page hand-off is best-effort. */ }
    setPlanClient(null)
    host.navigate('workflows')
  }
  const run = async (path: string, body: Record<string, unknown>, key: string) => {
    if (lock.current) return
    lock.current = true; setBusy(key); setError(''); setStatus('')
    try {
      await management(path, body)
      if (!live.current) return
      setStatus(path.endsWith('/quota') ? t('ag.quotaDone') : path.endsWith('/import-local') ? t('ag.localImported') : t('ag.settingsUpdated'))
      setRemoving(''); await subscriptions.reload()
      if (!path.endsWith('/quota')) await host.refresh()
    } catch (reason) { if (live.current) setError(path.endsWith('/import-local') ? t('ag.localImportFailed') : failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy('') }
  }
  // 两个列表各自入场：容器进视口后逐项错峰升起
  const clientReveal = useReveal<HTMLElement>(workbench.data?.clients.length ?? 0)
  const accountReveal = useReveal<HTMLElement>(accounts.length)
  const activePlanClient = planClient ? workbench.data?.clients.find(row => row.id === planClient.id) ?? planClient : null
  const rows = accounts.filter(account => `${account.label} ${account.provider} ${account.plan ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()))
  return <div className="wb-page">
    <header className="wb-heading"><div><h1>{t('nav.agents')}</h1></div>
      <div className="wb-heading-actions">
        <div className="wb-view-switch" role="tablist" aria-label={L('视图', 'View')}>
          <button type="button" role="tab" aria-selected={view === 'clients'} className={view === 'clients' ? 'is-active' : ''} onClick={() => setView('clients')}><Monitor size={14} />{t('ag.clients')}</button>
          <button type="button" role="tab" aria-selected={view === 'graph'} className={view === 'graph' ? 'is-active' : ''} onClick={() => setView('graph')}><Network size={14} />{L('子智能体图谱', 'Agent graph')}{runningAgents > 0 && <span className="wb-view-live">{runningAgents}</span>}</button>
        </div>
        <Button variant="outline" title={t('ag.refresh')} aria-label={t('ag.refresh')} disabled={workbench.loading || subscriptions.loading || !!busy} busy={workbench.loading || subscriptions.loading} onClick={() => void refresh()}><RefreshCw size={15} /><span>{t('action.refresh')}</span></Button>
      </div>
    </header>
    {view === 'graph' ? <AgentGraph active={active} onOpenClients={() => setView('clients')} /> : <div className="wb-clients-view">
      {runningAgents > 0 && <button type="button" className="wb-live-strip" onClick={() => setView('graph')}>
        <span className="wb-live-pulse" aria-hidden="true" />
        <strong>{L(`${runningAgents} 个子智能体正在工作`, `${runningAgents} agents working`)}</strong>
        {agentSummary.project?.name && <span className="wb-live-project">{agentSummary.project.name}</span>}
        {failedAgents > 0 && <span className="wb-live-failed">{L(`${failedAgents} 个失败`, `${failedAgents} failed`)}</span>}
        <span className="wb-live-link">{L('查看图谱', 'Open graph')}</span>
      </button>}
      <div className="wb-summary">
        <span><strong>{workbench.data ? workbench.data.clients.filter(client => client.installed && !client.adapter).length : '—'}</strong> {t('ag.installedClients')}</span>
        <span><i className="wb-dot" /><strong>{workbench.data ? workbench.data.clients.filter(client => client.running).length : '—'}</strong> {t('ag.running')}</span>
        {subscriptionsInHost
          ? <Button variant="outline" onClick={() => host.navigate('subscriptions')}><KeyRound size={15} />{t('ag.subsQuota')}</Button>
          : <span><strong>{subscriptions.data || workbench.data ? accounts.filter(account => account.enabled).length : '—'}</strong> {t('ag.enabledSubs')}</span>}
      </div>
    <div className="wb-section-heading"><h2><Monitor size={17} />{t('ag.clients')}</h2><Badge tone="blue">{t('ag.thirdPartyAccess')}</Badge></div>
    {workbench.error && <div className="wb-feedback wb-error" role="alert"><CircleAlert size={16} /><span>{workbench.error}</span><Button variant="outline" onClick={() => void workbench.reload()}>{t('action.retry')}</Button></div>}
    <section className="wb-client-list m-reveal" ref={clientReveal} aria-label={t('ag.clients')} aria-busy={workbench.loading}>
      {workbench.data?.clients.filter(client => !client.adapter).map((client, index) => <ClientRow key={client.id} client={client} summary={summary} index={index} onChanged={workbench.reload}
        mcpConfigured={mcpConfigured(client.id)} mcpBusy={mcpBusy === client.id} onPlan={setPlanClient}
        onToggleMcp={(target, enabled) => { void configureMcp(target, enabled).catch(() => {}) }} />)}
      {!workbench.data && workbench.loading && <div className="wb-empty" role="status"><RefreshCw size={22} /><strong>{t('ag.detecting')}</strong></div>}
      {workbench.data?.clients.length === 0 && <div className="wb-empty"><Terminal size={24} /><strong>{t('ag.noClients')}</strong><Button variant="outline" onClick={() => void workbench.reload()}>{t('ag.redetect')}</Button></div>}
    </section>
    {workbench.data?.clients.some(client => client.adapter) && <>
      <div className="wb-section-heading"><h2><Bot size={17} />{L('可接入客户端', 'Connectable clients')}</h2><Badge tone="blue">{workbench.data.clients.filter(client => client.connected).length}</Badge></div>
      <section className="wb-client-list m-reveal" aria-label={L('可接入客户端', 'Connectable clients')} aria-busy={workbench.loading}>
        {workbench.data.clients.filter(client => client.adapter).map(client => <AdapterRow key={client.id} client={client} availableModels={availableModels} onChanged={workbench.reload} />)}
      </section>
    </>}
    {!subscriptionsInHost && <div className="wb-subscriptions">
    <div className="wb-section-heading wb-subscription-heading"><h2><Clock3 size={17} />{t('ag.subsQuota')} <small>{accounts.length}</small></h2>
      <div><Button variant="outline" aria-expanded={local} onClick={() => setLocal(!local)}><FolderSearch size={15} />{t('ag.discoverLocal')}</Button><Button onClick={() => setImporting(true)}><Plus size={15} />{t('ag.importSub')}</Button></div></div>
    {local && <section className="wb-discovery" aria-label={t('ag.localSubs')}>
      <div className="wb-discovery-heading"><strong>{t('ag.localSubs')}</strong><Button variant="outline" disabled={discoveryLoading || !!busy} busy={discoveryLoading} onClick={() => void discover()}><FolderSearch size={15} />{discovered ? t('ag.rediscover') : t('ag.scanLocal')}</Button></div>
      <p>{t('ag.discoveryNotice')}</p>
      <ul><li>Codex: <code>~/.codex/auth.json</code></li><li>Claude Code: <code>~/.claude/.credentials.json</code></li><li>Gemini CLI: <code>~/.gemini/oauth_creds.json</code></li></ul>
      <p>{t('ag.discoveryUse')}</p>
      {discoveryError && <p role="alert" className="wb-error">{discoveryError}</p>}
      {candidates.map(candidate => <div className="wb-candidate" key={candidate.provider}><span><strong>{candidate.label}</strong><small>{candidate.provider}</small></span><Badge tone={candidate.available ? 'blue' : 'neutral'}>{candidate.available ? t('ag.importable') : t('ag.notFound')}</Badge><Button variant="outline" disabled={!candidate.available || !!busy} busy={busy === `local:${candidate.provider}`} onClick={() => void run('/subscriptions/import-local', { provider: candidate.provider }, `local:${candidate.provider}`)}><Upload size={14} />{t('ag.import')}</Button></div>)}
      {discovered && !discoveryLoading && !candidates.length && !discoveryError && <p className="wb-discovery-empty">{t('ag.noLocalSubs')}</p>}
    </section>}
    <div className="wb-toolbar"><label className="wb-search"><Search size={16} /><Input aria-label={t('ag.searchSubs')} placeholder={t('ag.searchSubsPlaceholder')} value={search} onChange={event => setSearch(event.target.value)} /></label><span className="wb-toolbar-meta">{t('ag.quotaWindows')}</span></div>
    {(error || subscriptions.error) && <div className="wb-feedback wb-error" role="alert"><CircleAlert size={16} /><span>{error || subscriptions.error}</span><Button variant="outline" disabled={!!busy} onClick={() => { setError(''); void subscriptions.reload() }}>{t('action.retry')}</Button></div>}
    {status && <div className="wb-feedback wb-status" role="status"><Check size={16} />{status}</div>}
    <section className="wb-account-list m-reveal" ref={accountReveal} aria-label={t('ag.subAccounts')} aria-busy={subscriptions.loading}>
      {rows.map((account, index) => {
        const windows = account.quota?.windows ?? []
        const fiveHour = windows.find(window => window.kind === 'five_hour' || window.windowSeconds === 18000 || /5\s*h|5.?hour|five.?hour|5.?小时|session|short/i.test(window.name))
        const weekly = windows.find(window => window.kind === 'weekly' || window.windowSeconds === 604800 || /week|seven.?day|7.?day|周|星期/i.test(window.name))
        const other = windows.filter(window => window !== fiveHour && window !== weekly)
        return <div className="wb-account" key={account.id} style={{ '--i': String(index) } as React.CSSProperties}>
          <div className="wb-account-info"><span className="wb-app-icon is-green"><KeyRound size={20} /></span><div><strong>{account.label}</strong><small>{account.provider}{account.plan || account.quota?.plan ? ` · ${account.plan || account.quota?.plan}` : ''}</small><small>{t.format('ag.modelsCount', { n: account.models?.length ?? 0 })}</small></div>
            <Switch checked={account.enabled} aria-label={t.format('ag.enableSub', { name: account.label })} disabled={!!busy} onCheckedChange={enabled => void run('/subscriptions/enabled', { id: account.id, enabled }, `enable:${account.id}`)} /></div>
          <div className="wb-quota-windows"><QuotaMeter title={t('ag.fiveHours')} window={fiveHour} /><QuotaMeter title={t('ag.weekly')} window={weekly} />{other.map((window, index) => <QuotaMeter title={displayModelName(window.name ?? '')} window={window} key={`${window.name}:${index}`} />)}</div>
          <div className="wb-account-actions"><Button variant="ghost" title={t.format('ag.refreshQuota', { name: account.label })} aria-label={t.format('ag.refreshQuota', { name: account.label })} disabled={!!busy} busy={busy === `quota:${account.id}`} onClick={() => void run('/subscriptions/quota', { id: account.id }, `quota:${account.id}`)}><RefreshCw size={15} /></Button>
            <Button variant="ghost" title={t.format('ag.removeSub', { name: account.label })} aria-label={t.format('ag.removeSub', { name: account.label })} className="wb-danger" disabled={!!busy} onClick={() => setRemoving(account.id)}><Trash2 size={15} /></Button></div>
          <div className="wb-account-health">
            <div className="health-caption"><strong>{t('health.forecast')}</strong><span>{forecastText(account.forecast)}</span></div>
            <details>
              <summary>{t('health.more')}</summary>
              {renderHealth(account.health)}
              <p className="health-note">{t('health.forecastNote')}</p>
            </details>
          </div>
          <div className="wb-account-foot"><Badge tone={account.enabled ? 'success' : 'neutral'}>{account.enabled ? t('action.enabled') : t('action.disabled')}</Badge>{!account.models?.length && <Badge>{t('ag.quotaOnly')}</Badge>}
            <span>{account.quota?.error ? t('ag.quotaUnavailable') : account.quota?.fetchedAt || account.quota?.checkedAt ? t.format('ag.updatedAt', { time: dateLabel(account.quota.fetchedAt ?? account.quota.checkedAt) }) : t('ag.quotaUnread')}{account.quota?.state ? ` · ${account.quota.state}` : ''}</span></div>
          {removing === account.id && <div className="wb-remove"><span>{t.format('ag.confirmRemoveSub', { name: account.label })}</span><Button variant="outline" disabled={!!busy} onClick={() => setRemoving('')}>{t('action.cancel')}</Button><Button variant="outline" className="wb-danger" disabled={!!busy} busy={busy === `remove:${account.id}`} onClick={() => void run('/subscriptions/remove', { id: account.id }, `remove:${account.id}`)}><Trash2 size={14} />{t('action.confirmRemove')}</Button></div>}
        </div>
      })}
      {!rows.length && <div className="wb-empty"><KeyRound size={24} /><strong>{search ? t('ag.noMatch') : subscriptions.loading ? t('ag.reading') : t('ag.none')}</strong>
        {search ? <Button variant="outline" onClick={() => setSearch('')}>{t('action.clearSearch')}</Button> : <Button variant="outline" onClick={() => setImporting(true)}><Plus size={14} />{t('ag.importSub')}</Button>}</div>}
    </section>
    {importing && active && <ImportSubscription candidates={candidates} onClose={() => setImporting(false)} onSaved={async () => { await Promise.all([subscriptions.reload(), host.refresh()]); if (live.current) setStatus(t('ag.imported')) }} />}
      </div>}
      {activePlanClient && active && <CliPlanDialog client={activePlanClient} models={models} mcpConfigured={mcpConfigured(activePlanClient.id)} mcpBusy={mcpBusy === activePlanClient.id}
        onConfigureMcp={enabled => configureMcp(activePlanClient, enabled)} copy={host.copy} onCreated={openWorkflow} onClose={() => setPlanClient(null)} />}
    </div>}
  </div>
}
