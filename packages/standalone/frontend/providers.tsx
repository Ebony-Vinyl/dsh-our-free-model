import { useId, useMemo, useRef, useState, useEffect } from 'react'
import { ArrowRight, Check, CircleAlert, FlaskConical, ListRestart, Plus, RefreshCw, Save, Search, Settings2, Trash2, X } from './system/icons'
import { Badge, Button, Input, Switch } from './components/ui'
import { ProviderIcon } from './components/provider-icon'
import { ProviderCredentialLink, type ProviderCredentialSource } from './components/provider-credential-link'
import { WorkbenchDialog } from './components/workbench-dialog'
import { failureMessage, management, useManagementResource } from './management'
import { directoryFormats, providerAuthLabel } from './models-data.mjs'
import { t } from './i18n.mjs'
import { useReveal } from './motion/hooks'
import type { Host, Model } from './types'

interface Provider extends ProviderCredentialSource {
  format: string; formats?: string[]; baseUrl: string; modelCount: number; models?: string[]; notes: string; custom?: boolean
}
interface ProviderKey {
  id?: string; name: string; apiKey: string; enabled: boolean; weight: number; hasKey?: boolean; keyHint?: string
}
interface Configuration {
  enabled: boolean; hasKey: boolean; keyHint?: string; baseUrl: string; models: string[]
  keys?: { id: string; name: string; hasKey: boolean; keyHint?: string; enabled: boolean; weight: number }[]
  metadata?: Model[]; hasProxy?: boolean; proxyHint?: string
  lastTest?: { ok?: boolean; at?: number } | number
}
interface Directory { registry: Provider[]; configured: Record<string, Configuration> }
const connected = (provider: Provider, config?: Configuration) => !!config?.enabled && (config.hasKey || provider.authKind === 'none')
const modelList = (text: string) => [...new Set(text.split(/[\n,]+/).map(row => row.trim()).filter(Boolean))]
const endpoint = (url: string) => {
  try { const value = new URL(url); return value.host + value.pathname.replace(/\/$/, '') } catch { return url || t('pd.endpointUnset') }
}

function CustomProviderDialog({ provider, onClose, onSaved }: { provider?: Provider; onClose(): void; onSaved(): Promise<void> }) {
  const [id, setId] = useState(provider?.id ?? '')
  const [name, setName] = useState(provider?.name ?? '')
  const [format, setFormat] = useState(provider?.format ?? 'openai-chat')
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? '')
  const [authKind, setAuthKind] = useState(provider?.authKind === 'none' ? 'none' : 'apiKey')
  const [models, setModels] = useState((provider?.models ?? []).join('\n'))
  const [apiKey, setApiKey] = useState('')
  const [notes, setNotes] = useState(provider?.notes ?? '')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError(''); setBusy('save')
    try {
      const record: Record<string, unknown> = {
        id: (provider?.id ?? id).trim(), name: name.trim(), format, baseUrl: baseUrl.trim(),
        authKind, models: modelList(models), notes: notes.trim(),
      }
      await management('/providers/custom/save', { customProvider: record })
      if (apiKey.trim()) await management('/providers/save', { providerId: record.id, apiKey: apiKey.trim(), enabled: true })
      await onSaved()
      onClose()
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy('') }
  }
  const remove = async () => {
    if (!provider || busy) return
    setError(''); setBusy('remove')
    try {
      await management('/providers/custom/remove', { providerId: provider.id })
      await onSaved()
      onClose()
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy('') }
  }
  return <WorkbenchDialog title={provider ? t.format('pd.editCustom', { name: provider.name }) : t('pd.addCustom')} onClose={onClose} busy={!!busy}>
    <form className="wb-form" onSubmit={event => void submit(event)}>
      <p className="wb-form-notes">{t('pd.customHelp')}</p>
      <div className="wb-form-grid">
        <label>{t('pd.customId')}<Input required disabled={!!busy || !!provider} maxLength={40} pattern="[a-z0-9][a-z0-9_-]{1,39}" value={id} placeholder="my-relay" onChange={event => setId(event.target.value)} /></label>
        <label>{t('pd.customName')}<Input required maxLength={80} value={name} placeholder={t('pd.customNamePlaceholder')} onChange={event => setName(event.target.value)} /></label>
      </div>
      <div className="wb-form-grid">
        <label>{t('pd.customFormat')}<select value={format} disabled={!!busy} onChange={event => setFormat(event.target.value)}>
          <option value="openai-chat">OpenAI Chat Completions</option>
          <option value="openai-responses">OpenAI Responses</option>
          <option value="anthropic-messages">Anthropic Messages</option>
        </select></label>
        <label>{t('pd.customAuth')}<select value={authKind} disabled={!!busy} onChange={event => setAuthKind(event.target.value)}>
          <option value="apiKey">API Key</option>
          <option value="none">{t('pd.customNoAuth')}</option>
        </select></label>
      </div>
      <label>{t('pd.apiUrl')}<Input required type="url" value={baseUrl} placeholder="https://api.example.com/v1" onChange={event => setBaseUrl(event.target.value)} /></label>
      {authKind === 'apiKey' && <label>API Key<Input type="password" autoComplete="new-password" spellCheck={false} value={apiKey}
        placeholder={provider ? t('pd.apiKeySaved') : t('pd.apiKeyPlaceholder')} onChange={event => setApiKey(event.target.value)} /></label>}
      <label>{t('pd.modelList')}<textarea rows={5} required spellCheck={false} value={models} placeholder={t('pd.customModelsPlaceholder')} onChange={event => setModels(event.target.value)} /></label>
      <label>{t('pd.customNotes')}<Input maxLength={500} value={notes} onChange={event => setNotes(event.target.value)} /></label>
      {error && <p className="wb-error" role="alert"><CircleAlert size={15} />{error}</p>}
      <div className="wb-form-actions">
        {provider && (removing
          ? <><Button variant="outline" disabled={!!busy} onClick={() => setRemoving(false)}>{t('action.cancel')}</Button><Button variant="outline" className="wb-danger" busy={busy === 'remove'} disabled={!!busy} onClick={() => void remove()}><Trash2 size={14} />{t('pd.confirmRemove')}</Button></>
          : <Button variant="ghost" className="wb-danger" disabled={!!busy} onClick={() => setRemoving(true)}><Trash2 size={14} />{t('pd.remove')}</Button>)}
        <Button variant="outline" disabled={!!busy} onClick={onClose}>{t('action.cancel')}</Button>
        <Button type="submit" busy={busy === 'save'}><Save size={15} />{t('action.save')}</Button>
      </div>
    </form>
  </WorkbenchDialog>
}

function ProviderEditor({ provider, configuration, onClose, onSaved }: {
  provider: Provider; configuration?: Configuration; onClose(): void; onSaved(): Promise<void>
}) {
  const keyId = useId()
  const [key, setKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(configuration?.baseUrl || provider.baseUrl)
  const [metadata, setMetadata] = useState<Model[]>(configuration?.metadata ?? [])
  const [models, setModels] = useState((configuration?.models ?? provider.models ?? []).join('\n'))
  // Optional edits never send the masked URL back as credentials.
  const [proxy, setProxy] = useState('')
  const [removeProxy, setRemoveProxy] = useState(false)
  const [enabled, setEnabled] = useState(configuration?.enabled ?? true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [saved, setSaved] = useState(!!configuration)
  const [hasKey, setHasKey] = useState(!!configuration?.hasKey)
  const [dirty, setDirty] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [keys, setKeys] = useState<ProviderKey[]>(() => (configuration?.keys ?? []).map(row => ({
    id: row.id, name: row.name, apiKey: '', enabled: row.enabled, weight: row.weight, hasKey: row.hasKey, keyHint: row.keyHint,
  })))
  const [keysDirty, setKeysDirty] = useState(false)
  const live = useRef(true)
  const lock = useRef(false)
  useEffect(() => () => { live.current = false }, [])
  const change = (action: () => void) => { action(); setDirty(true); setStatus(''); setRemoving(false) }
  const changeKeys = (action: () => void) => { action(); setKeysDirty(true); setDirty(true); setStatus('') }
  const keyReady = (row: ProviderKey) => row.hasKey === true || row.apiKey.trim() !== ''
  const run = async (action: string) => {
    if (lock.current) return
    lock.current = true
    setError(''); setStatus(''); setBusy(action)
    try {
      if (action === 'save') {
        const url = new URL(baseUrl.trim())
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(t('ag.invalidUrl'))
        if (!key.trim() && !hasKey && provider.authKind !== 'none' && !keys.some(row => row.enabled && keyReady(row))) throw new Error(t('ag.apiKeyRequired'))
        const payload: Record<string, unknown> = {
          providerId: provider.id, ...(key.trim() ? { apiKey: key.trim() } : {}),
          baseUrl: url.toString(), models: modelList(models), enabled,
          ...(removeProxy || proxy.trim() ? { proxy: proxy.trim() } : {}),
        }
        if (keysDirty) {
          payload.keys = keys.filter(row => row.id || row.apiKey.trim()).map(row => ({
            ...(row.id ? { id: row.id } : {}), name: row.name.trim(), enabled: row.enabled, weight: row.weight,
            ...(row.apiKey.trim() ? { apiKey: row.apiKey.trim() } : {}),
          }))
        }
        await management('/providers/save', payload)
        if (!live.current) return
        setProxy(''); setRemoveProxy(false)
        setHasKey(hasKey || !!key.trim())
        setKeys(previous => previous.map(row => row.apiKey.trim()
          ? { ...row, apiKey: '', hasKey: true, keyHint: `…${row.apiKey.trim().slice(-4)}` } : row))
        setKey(''); setSaved(true); setDirty(false); setKeysDirty(false); setStatus(t('pd.saved'))
      } else if (action === 'test') {
        const result = await management<{ ok?: boolean; success?: boolean; lastTest?: { ok?: boolean } }>('/providers/test', { providerId: provider.id })
        if (result.ok === false || result.success === false || result.lastTest?.ok === false) throw new Error(t('pd.testFailed'))
        if (!live.current) return
        setStatus(result.ok === true || result.success === true || result.lastTest?.ok === true ? t('pd.testPassed') : t('pd.testIndeterminate'))
      } else if (action === 'discover') {
        const result = await management<{ metadata?: Model[]; models?: (string | { id: string })[]; configured?: Configuration; provider?: Configuration }>('/providers/discover', { providerId: provider.id })
        if (!live.current) return
        const discovered = result.models ?? result.configured?.models ?? result.provider?.models
        if (discovered) {
          setMetadata(result.metadata ?? [])
          setModels(discovered.map(row => typeof row === 'string' ? row : row.id).join('\n'))
          setDirty(true)
          setStatus(t.format('pd.discovered', { n: discovered.length }))
        } else setStatus(t('pd.discoverEmpty'))
      } else {
        await management('/providers/remove', { providerId: provider.id })
        if (!live.current) return
        setKey(''); await onSaved(); onClose(); return
      }
      await onSaved()
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy('') }
  }
  return <WorkbenchDialog title={t.format(saved ? 'pd.configTitle' : 'pd.connectTitle', { name: provider.name })} onClose={onClose} busy={!!busy}>
    <form className="wb-form" onSubmit={event => { event.preventDefault(); void run('save') }}>
      <div className="wb-form-meta">
        {directoryFormats(provider).map(format => <Badge key={format} tone="blue">{format}</Badge>)}
        {provider.category.toLowerCase() !== provider.authKind.toLowerCase() && <Badge>{provider.category}</Badge>}
        <span>{providerAuthLabel(provider.authKind)}</span>
      </div>
      {provider.notes && <p className="wb-form-notes">{provider.notes}</p>}
      <label>{t('pd.apiUrl')}<Input required type="url" value={baseUrl} disabled={!!busy} onChange={event => change(() => setBaseUrl(event.target.value))} /></label>
      <label>{t('pd.proxyUrl')}<Input type="password" autoComplete="new-password" spellCheck={false} value={proxy}
        placeholder={configuration?.hasProxy && !removeProxy ? t('pd.proxySaved') : t('pd.proxyPlaceholder')} disabled={!!busy}
        onChange={event => change(() => { setProxy(event.target.value); setRemoveProxy(false) })} /></label>
      {configuration?.hasProxy && <div className="wb-form-switch">
        <span>{removeProxy ? t('pd.proxyRemoving') : configuration.proxyHint || t('pd.proxySaved')}</span>
        <Button type="button" variant="ghost" disabled={!!busy} onClick={() => change(() => { setProxy(''); setRemoveProxy(!removeProxy) })}>
          {removeProxy ? t('pd.proxyUndo') : t('pd.proxyClear')}
        </Button>
      </div>}
      <p className="wb-form-notes">{t('pd.proxyRisk')}</p>
      <div className="pd-key-field">
        <div className="wb-form-switch"><label htmlFor={keyId}>API Key</label><ProviderCredentialLink provider={provider} /></div>
        <Input id={keyId} type="password" autoComplete="new-password" spellCheck={false} value={key}
          placeholder={hasKey ? t('pd.apiKeySaved') : t('pd.apiKeyPlaceholder')} disabled={!!busy}
          onChange={event => change(() => setKey(event.target.value))} />
      </div>
      <div className="wb-keys">
        <div className="wb-keys-head"><span>{t('pd.multiKeys')}</span><Button type="button" variant="ghost" size="sm" disabled={!!busy || keys.length >= 50}
          onClick={() => changeKeys(() => setKeys(previous => [...previous, { name: '', apiKey: '', enabled: true, weight: 1 }]))}><Plus size={13} />{t('pd.addKey')}</Button></div>
        <p className="wb-form-notes">{t('pd.multiKeysHelp')}</p>
        {keys.map((row, index) => <div className="wb-key-row" key={row.id ?? `new-${index}`}>
          <Input aria-label={t('pd.keyName')} placeholder={t('pd.keyName')} value={row.name} disabled={!!busy}
            onChange={event => changeKeys(() => setKeys(previous => previous.map((item, i) => i === index ? { ...item, name: event.target.value } : item)))} />
          <Input type="password" autoComplete="new-password" spellCheck={false} aria-label={t('pd.keyValue')}
            placeholder={row.hasKey ? (row.keyHint ? t.format('pd.keySavedHint', { hint: row.keyHint }) : t('pd.apiKeySaved')) : t('pd.apiKeyPlaceholder')}
            value={row.apiKey} disabled={!!busy}
            onChange={event => changeKeys(() => setKeys(previous => previous.map((item, i) => i === index ? { ...item, apiKey: event.target.value } : item)))} />
          <label className="wb-checkbox" title={t('pd.keyEnabled')}><input type="checkbox" checked={row.enabled} disabled={!!busy}
            onChange={event => changeKeys(() => setKeys(previous => previous.map((item, i) => i === index ? { ...item, enabled: event.target.checked } : item)))} /><span>{t('pd.keyEnabledShort')}</span></label>
          <Input type="number" min={0} max={1000} className="wb-key-weight" aria-label={t('pd.keyWeight')} title={t('pd.keyWeight')} value={row.weight} disabled={!!busy}
            onChange={event => changeKeys(() => setKeys(previous => previous.map((item, i) => i === index ? { ...item, weight: Number(event.target.value) || 0 } : item)))} />
          <Button type="button" variant="ghost" size="icon" aria-label={t('pd.removeKey')} title={t('pd.removeKey')} disabled={!!busy}
            onClick={() => changeKeys(() => setKeys(previous => previous.filter((_, i) => i !== index)))}><X size={14} /></Button>
        </div>)}
      </div>
      <label>{t('pd.modelList')}<textarea rows={5} spellCheck={false} value={models} placeholder={t('pd.modelPlaceholder')} disabled={!!busy} onChange={event => change(() => setModels(event.target.value))} /></label>
      {metadata.length > 0 && <details><summary>{t('pd.modelList')}</summary>{metadata.map(row => <p className="wb-form-notes" key={row.id}>
        {row.id} · {t('mdl.context')} {row.contextWindow ?? t('mdl.unknown')}{row.maxContextWindow ? ' / ' + row.maxContextWindow : ''} · {t('mdl.output')} {row.maxOutput ?? t('mdl.unknown')} · {row.efforts?.map(id => id === row.effortDefault ? id + ' ✓' : id).join(' / ')}
      </p>)}</details>}
      <div className="wb-form-switch"><span>{t('pd.enable')}</span><Switch checked={enabled} disabled={!!busy} aria-label={t('pd.enable')} onCheckedChange={value => change(() => setEnabled(value))} /></div>
      {error && <p className="wb-error" role="alert"><CircleAlert size={15} />{error}</p>}
      {status && <p className="wb-status" role="status"><Check size={15} />{status}</p>}
      <div className="wb-form-actions">
        <Button variant="outline" disabled={!!busy || !saved || dirty} onClick={() => void run('test')} busy={busy === 'test'}><FlaskConical size={15} />{t('pd.test')}</Button>
        <Button variant="outline" disabled={!!busy || !saved || dirty} onClick={() => void run('discover')} busy={busy === 'discover'}><ListRestart size={15} />{t('pd.discover')}</Button>
        <Button type="submit" disabled={!!busy} busy={busy === 'save'}><Save size={15} />{saved ? t('pd.saveConfig') : t('pd.saveAndConnect')}</Button>
      </div>
      {saved && <div className="wb-remove">
        {removing ? <><span>{t('pd.removeConfirm')}</span><Button variant="outline" disabled={!!busy} onClick={() => setRemoving(false)}>{t('action.cancel')}</Button><Button variant="outline" className="wb-danger" busy={busy === 'remove'} disabled={!!busy} onClick={() => void run('remove')}><Trash2 size={14} />{t('pd.confirmRemove')}</Button></>
          : <Button variant="ghost" className="wb-danger" disabled={!!busy} onClick={() => setRemoving(true)}><Trash2 size={14} />{t('pd.remove')}</Button>}
      </div>}
    </form>
  </WorkbenchDialog>
}

export function Providers({ active, host }: { active: boolean; host: Host }) {
  const { data, error, loading, reload } = useManagementResource<Directory>('/providers', active)
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const [filter, setFilter] = useState('all')
  const [selected, setSelected] = useState<Provider>()
  const [custom, setCustom] = useState<Provider | 'new' | undefined>(undefined)
  const registry = data?.registry ?? []
  const configured = data?.configured ?? {}
  const categories = useMemo(() => [...new Set(registry.map(row => row.category))], [data])
  const totalConnected = registry.filter(row => connected(row, configured[row.id])).length
  const rows = registry.filter(row => {
    const isConnected = connected(row, configured[row.id])
    return `${row.name} ${row.id} ${row.baseUrl} ${row.category} ${directoryFormats(row).join(' ')}`.toLowerCase().includes(search.toLowerCase().trim())
      && (category === 'all' || row.category === category)
      && (filter === 'all' || (filter === 'connected' ? isConnected : !isConnected))
  })
  // 列表入场：容器进视口后逐项错峰升起（只播一次）
  const reveal = useReveal<HTMLDivElement>(rows.length)
  return <div className="pd-page">
    <header className="wb-heading"><div><h1>{t('nav.providers')}</h1><p>{t('pd.sub')}</p></div>
      <div className="wb-heading-actions">
        <Button variant="outline" disabled={loading || !!selected} onClick={() => setCustom('new')}><Plus size={15} />{t('pd.addCustom')}</Button>
        <Button variant="outline" title={t('pd.refresh')} aria-label={t('pd.refresh')} disabled={loading || !!selected} busy={loading} onClick={() => void reload()}><RefreshCw size={15} /><span>{t('action.refresh')}</span></Button>
      </div></header>
    <div className="wb-summary"><span><strong>{data ? registry.length : '—'}</strong> {t('pd.all')}</span><span><i className="wb-dot" /><strong>{data ? totalConnected : '—'}</strong> {t('pd.connected')}</span><span><strong>{data ? registry.length - totalConnected : '—'}</strong> {t('pd.disconnected')}</span></div>
    <div className="wb-toolbar"><label className="wb-search"><Search size={16} /><Input aria-label={t('pd.search')} value={search} placeholder={t('pd.searchPlaceholder')} onChange={event => setSearch(event.target.value)} /></label>
      <select aria-label={t('pd.category')} value={category} onChange={event => setCategory(event.target.value)}><option value="all">{t('pd.allCategories')}</option>{categories.map(value => <option key={value} value={value}>{value}</option>)}</select>
      <div className="wb-segments" aria-label={t('pd.status')}>{[['all', t('pd.allStatus')], ['connected', t('pd.connected')], ['pending', t('pd.disconnected')]].map(([id, name]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{name}</button>)}</div></div>
    {error && <div className="wb-feedback wb-error" role="alert"><CircleAlert size={16} /><span>{error}</span><Button variant="outline" disabled={loading} onClick={() => void reload()}>{t('action.retry')}</Button></div>}
    <div className="wb-list-caption"><span>{t.format('pd.count', { n: rows.length })}</span><span>{t('pd.columns')}</span></div>
    <div className="pd-list m-reveal" ref={reveal} aria-busy={loading}>
      {rows.map((provider, index) => {
        const config = configured[provider.id], isConnected = connected(provider, config)
        const formats = directoryFormats(provider)
        return <div className="pd-row" key={provider.id} style={{ '--i': String(index) } as React.CSSProperties}>
          <span className={`wb-app-icon ${isConnected ? 'is-green' : ''}`}><ProviderIcon id={provider.id} name={provider.name} /></span>
          <div className="pd-name"><strong>{provider.name}</strong><small title={config?.baseUrl || provider.baseUrl}>{endpoint(config?.baseUrl || provider.baseUrl)}</small></div>
          <div className="pd-protocol" data-multiple={formats.length > 1 || undefined}>
            {formats.map(format => <Badge key={format}>{format}</Badge>)}
            <small>{providerAuthLabel(provider.category)}</small>
          </div>
          <span className="pd-model-count">{config?.models?.length ?? provider.modelCount ?? t('action.unknown')} <small>{t('pd.models')}</small></span>
          <Badge tone={isConnected ? 'success' : 'neutral'} dot={isConnected}>{isConnected ? t('pd.connected') : t('pd.disconnected')}</Badge>
          <div className="pd-actions">
            <Button variant="outline" onClick={() => ['oauth', 'adc'].includes(provider.authKind) ? host.navigate('agents') : setSelected(provider)}>{isConnected || config ? <Settings2 size={14} /> : <ArrowRight size={14} />}{['oauth', 'adc'].includes(provider.authKind) ? t('pd.importSub') : isConnected || config ? t('pd.configure') : t('pd.connect')}</Button>
            {provider.custom && <Button variant="ghost" size="icon" title={t.format('pd.editCustom', { name: provider.name })} aria-label={t.format('pd.editCustom', { name: provider.name })} onClick={() => setCustom(provider)}><Settings2 size={14} /></Button>}
          </div>
        </div>
      })}
      {!data && loading && <div className="wb-empty" role="status"><RefreshCw size={22} /><strong>{t('pd.reading')}</strong></div>}
      {data && rows.length === 0 && <div className="wb-empty"><Search size={24} /><strong>{registry.length ? t('pd.noMatch') : t('pd.empty')}</strong>
        {registry.length > 0 && <Button variant="outline" onClick={() => { setSearch(''); setCategory('all'); setFilter('all') }}>{t('action.clearFilters')}</Button>}</div>}
    </div>
    {selected && active && <ProviderEditor key={selected.id} provider={selected} configuration={configured[selected.id]} onClose={() => setSelected(undefined)} onSaved={async () => { await Promise.all([reload(), host.refresh()]) }} />}
    {custom && active && <CustomProviderDialog provider={custom === 'new' ? undefined : custom} onClose={() => setCustom(undefined)} onSaved={async () => { await Promise.all([reload(), host.refresh()]) }} />}
  </div>
}
