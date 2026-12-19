import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Activity, ArrowRight, ChevronDown, Cpu, HardDrive, Radio, RefreshCw, Server, Settings2, Zap } from './system/icons'
import { Badge, Button, Card, Input } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { numLocale, t } from './i18n.mjs'
import { c10Request, useManagementAction } from './management'
import type { LocalModel, LocalModelsView, LocalProvider, LocalProviderId, LocalTestResult, LocalUnloadResult } from './multimodal-types'
import type { Host } from './types'
import './local-models.css'

const providers = { ollama: 'Ollama', lmstudio: 'LM Studio', llamacpp: 'llama.cpp' }
const icons = { ollama: Cpu, lmstudio: HardDrive, llamacpp: Server }

const measured = (ms: number | null) => ms === null ? '—' : t.format('local.ms', { value: Math.round(ms) })
function bytes(value: number | null) {
  if (value === null) return t('local.unknown')
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(value || 1) / Math.log(1024))))
  return new Intl.NumberFormat(numLocale(), { maximumFractionDigits: 1 }).format(value / 1024 ** unit) + ' ' + units[unit]
}

type Dialog = { kind: 'config'; baseUrl: string; enabled: boolean }
  | { kind: 'unload'; model: LocalModel; instanceId: string }

export default function LocalModels({ host }: { host: Host }) {
  const [view, setView] = useState<LocalModelsView>()
  const [selected, setSelected] = useState<LocalProviderId>('ollama')
  const [notice, setNotice] = useState('')
  const [test, setTest] = useState<LocalTestResult>()
  const [dialog, setDialog] = useState<Dialog>()
  const dialogTrigger = useRef<HTMLButtonElement>(null)
  const configureButton = useRef<HTMLButtonElement>(null)
  const { run, pending, error, setError } = useManagementAction()
  const provider = view?.providers.find(row => row.id === selected)

  const reload = () => run('refresh:all', async signal => {
    const cached = await c10Request<LocalModelsView>('/local-models', undefined, signal)
    if (!signal.aborted) setView(cached)
    return c10Request<LocalModelsView>('/local-models/refresh', {}, signal)
  }, setView)
  useEffect(() => { void reload() }, [run])
  useLayoutEffect(() => {
    const trigger = dialogTrigger.current
    if (dialog || pending || !trigger) return
    dialogTrigger.current = null
    const target = trigger.isConnected && !trigger.disabled ? trigger
      : (trigger.isConnected ? trigger.closest('li')?.querySelector<HTMLButtonElement>('button:not(:disabled)') : null)
        ?? configureButton.current
    target?.focus()
  }, [dialog, pending])

  const choose = (id: LocalProviderId) => {
    setSelected(id)
    setNotice('')
    setError('')
  }
  const refresh = (providerId?: LocalProviderId) => {
    setNotice('')
    setTest(undefined)
    void run('refresh:' + (providerId ?? 'all'),
      signal => c10Request<LocalModelsView>('/local-models/refresh', providerId ? { providerId } : {}, signal),
      setView)
  }
  const close = () => { setDialog(undefined); setError('') }
  const open = (trigger: HTMLButtonElement, next: Dialog) => {
    dialogTrigger.current = trigger
    setError('')
    setDialog(next)
  }
  const act = (operation: 'select' | 'test', model?: LocalModel) => {
    if (!provider) return
    const body = { providerId: provider.id, ...(model && { modelId: model.modelId }) }
    setNotice('')
    if (operation === 'test') {
      setTest(undefined)
      void run('test:' + (model?.id ?? provider.id), signal => c10Request<LocalTestResult>('/local-models/test', body, signal), setTest)
      return
    }
    void run('select:' + model?.id, signal => c10Request<LocalModelsView>('/local-models/select', body, signal), result => {
      setView(result)
      setNotice(t('local.selected'))
    })
  }
  const save = () => {
    if (!provider || !dialog) return
    setNotice('')
    if (dialog.kind === 'config') {
      void run('config', signal => c10Request<LocalModelsView>('/local-models/config', {
        providerId: provider.id, baseUrl: dialog.baseUrl.trim(), enabled: dialog.enabled,
      }, signal), result => {
        setView(result)
        setTest(undefined)
        close()
        setNotice(t('local.saved'))
      })
      return
    }
    void run('unload', signal => c10Request<LocalUnloadResult>('/local-models/unload', {
      providerId: provider.id, modelId: dialog.model.modelId, ...(dialog.instanceId && { instanceId: dialog.instanceId }),
    }, signal), result => {
      setView(current => current && { ...current, providers: current.providers.map(row => row.id === result.provider.id ? result.provider : row) })
      close()
      setNotice(t('local.outcome.' + result.outcome))
    })
  }

  return <div className="c10-local" data-testid="local-models">
    <header className="c10-local-heading">
      <div><h1>{t('nav.localModels')}</h1><p>{t('local.subtitle')}</p></div>
      <Button variant="outline" busy={pending === 'refresh:all'} disabled={!!pending}
        onClick={() => void (view ? refresh() : reload())}><RefreshCw size={16} />{t('local.refreshAll')}</Button>
    </header>
    <div className="c10-runner-grid" aria-label={t('local.engines')}>
      {Object.entries(providers).map(([id, label]) => {
        const runner = view?.providers.find(row => row.id === id)
        const Icon = icons[id as LocalProviderId]
        const status = runner?.status ?? 'unchecked'
        return <button key={id} type="button" className="c10-runner-card" aria-pressed={selected === id} onClick={() => choose(id as LocalProviderId)}>
          <span className="c10-runner-top"><span className="c10-runner-icon"><Icon size={19} aria-hidden="true" /></span>
            <Badge dot tone={status === 'online' ? 'success' : status === 'unchecked' ? 'neutral' : 'warning'}>{t('local.status.' + status)}</Badge></span>
          <strong>{label}</strong>
          <span className="c10-runner-address">{runner?.baseUrl ?? t('local.awaiting')}</span>
          <span className="c10-runner-meta">{runner ? t.format('local.count', { count: runner.models.length }) : '—'}{runner?.stale && ' · ' + t('local.stale')}</span>
        </button>
      })}
    </div>
    {error && !dialog && <p className="c10-local-error" role="alert">{error}</p>}
    {notice && <p className="c10-local-note" role="status">{notice}</p>}
    {!provider && pending && <p role="status">{t('local.discovering')}</p>}
    {provider && <Card className="c10-provider-card" aria-busy={!!pending}>
      <header className="c10-provider-heading">
        <div><h2>{providers[provider.id]}</h2><p>{provider.enabled ? t('local.enabled') : t('local.disabled')}{provider.protocol && ' · ' + provider.protocol}</p></div>
        <div className="c10-local-actions">
          <Button variant="outline" size="sm" disabled={!!pending} busy={pending === 'refresh:' + provider.id} onClick={() => refresh(provider.id)}><RefreshCw size={15} />{t('local.refresh')}</Button>
          <Button variant="outline" size="sm" disabled={!!pending} busy={pending === 'test:' + provider.id} onClick={() => act('test')}><Activity size={15} />{t('local.ping')}</Button>
          <Button ref={configureButton} variant="outline" size="sm" disabled={!!pending}
            onClick={event => open(event.currentTarget, { kind: 'config', baseUrl: provider.baseUrl, enabled: provider.enabled })}><Settings2 size={15} />{t('local.configure')}</Button>
        </div>
      </header>
      <dl className="c10-local-metrics">
        <div><dt>{t('local.latency')}</dt><dd>{measured(test?.providerId === provider.id && test.latencyMs !== null ? test.latencyMs : provider.latencyMs)}</dd></div>
        <div><dt>{t('local.lastChecked')}</dt><dd>{provider.checkedAt ? new Date(provider.checkedAt).toLocaleString(numLocale()) : '—'}</dd></div>
        <div><dt>{t('local.default')}</dt><dd>{view?.defaultModelId ?? t('local.noDefault')}</dd></div>
      </dl>
      {provider.stale && <p className="c10-local-note" role="status">{t('local.staleHelp')}</p>}
      {test?.providerId === provider.id && <div role="status" className="c10-test-result">
        <Zap size={16} aria-hidden="true" />
        <span>{t('local.status.' + test.status)}{test.modelId && ' · ' + test.modelId}</span>
        {test.modelId && <span>{t('local.ttft')} <strong>{measured(test.ttftMs)}</strong> · {t('local.total')} <strong>{measured(test.totalMs)}</strong></span>}
      </div>}
      {provider.models.length === 0 && <div className="c10-local-empty"><Server size={24} aria-hidden="true" />
        <h3>{t(provider.status === 'online' ? 'local.emptyOnline' : 'local.empty')}</h3><p>{t('local.emptyHelp')}</p></div>}
      <ul className="c10-model-list">
        {provider.models.map(model => {
          const isDefault = view?.defaultModelId === model.id
          return <li key={model.id} className="c10-model-row">
            <div className="c10-model-info">
              <div className="c10-model-name"><strong title={model.id}>{model.displayName}</strong>
                {isDefault && <Badge tone="blue">{t('local.default')}</Badge>}
                <Badge tone={model.runtime.state === 'loaded' ? 'success' : 'neutral'}>{t('local.runtime.' + model.runtime.state)}</Badge>
                <Badge>{t(model.capabilities.vision === true ? 'local.vision' : model.capabilities.vision === false ? 'local.noVision' : 'local.visionUnknown')}</Badge>
                {model.scope !== 'installed-local' && <Badge>{t('local.scope.' + model.scope)}</Badge>}
              </div>
              <div className="c10-model-meta">
                <span>{t('local.disk')} {bytes(model.metadata.sizeBytes)}</span>
                <span>{t('local.vram')} {bytes(model.runtime.vramBytes)}</span>
                {model.metadata.parameterLabel && <span>{model.metadata.parameterLabel}</span>}
                {model.metadata.quantization && <span>{model.metadata.quantization}</span>}
                {model.kind !== 'chat' && model.kind !== 'unknown' && <span>{t('local.kind.' + model.kind)}</span>}
              </div>
            </div>
            <div className="c10-local-actions">
              <Button variant="outline" size="sm" disabled={!model.operations.select || isDefault || !!pending}
                busy={pending === 'select:' + model.id} onClick={() => act('select', model)}>{t('local.makeDefault')}</Button>
              <Button variant="outline" size="sm" disabled={!model.operations.test || !!pending}
                busy={pending === 'test:' + model.id} onClick={() => act('test', model)}>{t('local.benchmark')}</Button>
              <Button variant="ghost" size="sm" disabled={!model.operations.unload || !!pending}
                onClick={event => open(event.currentTarget, { kind: 'unload', model, instanceId: model.runtime.instanceIds.length === 1 ? model.runtime.instanceIds[0] : '' })}>{t('local.unload')}</Button>
            </div>
          </li>
        })}
      </ul>
    </Card>}
    <div className="c10-local-footer"><Radio size={17} aria-hidden="true" /><p>{t('local.routeHint')}</p>
      <Button variant="ghost" onClick={() => host.navigate('routing')}>{t('nav.routing')} <ArrowRight size={15} /></Button></div>
    {dialog && <WorkbenchDialog title={t(dialog.kind === 'config' ? 'local.configure' : 'local.unload')} onClose={close} busy={!!pending}>
      <form className="c10-local-form" onSubmit={event => { event.preventDefault(); save() }}>
        {dialog.kind === 'config' ? <>
          <label>{t('local.address')}<Input value={dialog.baseUrl} autoFocus spellCheck={false} disabled={!!pending}
            onChange={event => setDialog({ ...dialog, baseUrl: event.target.value })} /></label>
          <p>{t('local.addressHint')}</p>
          <label className="c10-local-checkbox"><input type="checkbox" checked={dialog.enabled} disabled={!!pending}
            onChange={event => setDialog({ ...dialog, enabled: event.target.checked })} />{t('local.enableRunner')}</label>
        </> : <>
          <p>{t.format('local.unloadHelp', { model: dialog.model.displayName })}</p>
          {dialog.model.runtime.instanceIds.length > 1 && <label>{t('local.instance')}
            <span className="c10-local-select"><select value={dialog.instanceId} disabled={!!pending} onChange={event => setDialog({ ...dialog, instanceId: event.target.value })}>
              <option value="">{t('local.chooseInstance')}</option>
              {dialog.model.runtime.instanceIds.map(id => <option key={id}>{id}</option>)}
            </select><ChevronDown size={15} aria-hidden="true" /></span>
          </label>}
        </>}
        {error && <p className="c10-local-error" role="alert">{error}</p>}
        <div className="c10-local-actions"><Button type="submit" busy={!!pending} disabled={dialog.kind === 'unload' && dialog.model.runtime.instanceIds.length > 1 && !dialog.instanceId}>
          {t(dialog.kind === 'config' ? 'local.save' : 'local.unload')}</Button></div>
      </form>
    </WorkbenchDialog>}
  </div>
}
