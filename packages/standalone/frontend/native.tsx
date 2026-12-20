import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowLeft, ArrowRight, Check, CircleAlert, ExternalLink, KeyRound, RefreshCw, ShieldCheck } from './system/icons'
import { Badge, Button, Card, Input } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { management, managementBase, failureMessage, useManagementResource } from './management'
import { bindT, getLocale } from './i18n.mjs'
import { accountKey, authPending, channelKey, formInput, importKindFor, inputFields, nativeRpc, parseImportSnapshot, presentationUrl, publicModelId, sessionParams } from './native-data.mjs'
import type { Host, ModelTestResult } from './types'
import type { NativeAccount, NativeAction, NativeChannel, NativeMethodAvailability, NativeModel, NativePresentation, NativeSchema, NativeSession, NativeUsage } from './native-types'
import './native.css'
import 'ofm-shared-styles.css'

const pagesRequest = async (path: string, body?: unknown, signal?: AbortSignal) => {
  const value = await management<any>(path, body, signal, { timeoutMs: 35000 })
  if (path.endsWith('/native/status')) {
    const manager = value?.packagesManager
    if (manager?.enabled === true && Array.isArray(manager.packages) && Array.isArray(value?.packages)) {
      const disabled = new Set(manager.packages.filter((row: any) => typeof row?.id === 'string' && row.enabled === false).map((row: any) => row.id))
      if (disabled.size) return { ...value, packages: value.packages.map((row: any) => disabled.has(row.id) ? { ...row, state: 'disabled' } : row) }
    }
  }
  return value
}
interface NativePageRefresh { disabledPackageIds: string[]; refreshRevision: number; refreshError: string }

const NativePages = lazy(() => import('ofm-shared-client').then(({ shared }) => ({ default: ({ disabledPackageIds, refreshRevision, refreshError }: NativePageRefresh) => {
  const t = bindT((key: string) => shared.DICT[getLocale()][key] ?? key)
  const root = useRef<HTMLDivElement>(null), handledRevision = useRef(0)
  const disabledKey = disabledPackageIds.join('|'), refreshLabel = t('nativePages.refresh'), closeLabel = t('nativePages.close')
  const disabledPackages = useRef(new Set<string>()), packageGenerations = useRef(new Map<string, number>())
  const pageLists = useRef(new WeakMap<AbortSignal, Map<string, unknown[]>>())
  const latestRefreshRevision = useRef(refreshRevision)
  useLayoutEffect(() => {
    const next = new Set(disabledPackageIds), previous = disabledPackages.current
    for (const packageId of new Set([...previous, ...next])) if (previous.has(packageId) !== next.has(packageId)) {
      packageGenerations.current.set(packageId, (packageGenerations.current.get(packageId) ?? 0) + 1)
    }
    disabledPackages.current = next
    latestRefreshRevision.current = refreshRevision
    if (refreshError || next.size === 0) return
    const panel = root.current?.querySelector<HTMLElement>('[data-testid="native-extension-pages"]')
    const frame = panel?.querySelector<HTMLIFrameElement>('iframe[title]')
    const openPackageId = frame?.title.split(' / ')[0]
    if (panel && openPackageId && next.has(openPackageId)) {
      Array.from(panel.querySelectorAll('button')).find(button => button.textContent?.trim() === closeLabel)?.click()
    }
  }, [closeLabel, disabledKey, refreshError, refreshRevision])
  const request = useCallback(async (path: string, body?: unknown, signal?: AbortSignal) => {
    if (path === '/native/status' && signal) {
      const status: NativeHostStatus = await pagesRequest(path, body, signal)
      if (!Array.isArray(status?.packages)) return status
      const candidates = status.packages.filter(pkg => pkg.state !== 'disabled')
      const rowsByPackage = new Map<string, unknown[]>()
      // The shared panel publishes all packages together. Wait for the full batch
      // before handing it rows so earlier results also use the latest disabled set.
      for (const { id } of candidates) {
        const rows = await pagesRequest('/native/rpc', { packageId: id, method: 'pages.list', params: {} }, signal)
        if (!Array.isArray(rows)) throw new Error('PAGE_RESPONSE_INVALID')
        rowsByPackage.set(id, rows)
      }
      pageLists.current.set(signal, rowsByPackage)
      return { ...status, packages: candidates.filter(({ id }) => !disabledPackages.current.has(id)) }
    }
    const rpc = body as { method?: unknown; packageId?: unknown } | undefined
    if (path === '/native/rpc' && rpc?.method === 'pages.list' && typeof rpc.packageId === 'string') {
      const cachedRows = signal && pageLists.current.get(signal)?.get(rpc.packageId)
      const rows = cachedRows ?? await pagesRequest(path, body, signal)
      return disabledPackages.current.has(rpc.packageId) ? [] : rows
    }
    if (!path.endsWith('/native/pages/open')) return pagesRequest(path, body, signal)
    const packageId = rpc?.packageId
    if (typeof packageId !== 'string') return pagesRequest(path, body, signal)
    const generation = packageGenerations.current.get(packageId) ?? 0
    if (disabledPackages.current.has(packageId)) throw new Error('NATIVE_PAGE_PACKAGE_DISABLED')
    const opened = await pagesRequest(path, body, signal)
    const isStale = disabledPackages.current.has(packageId) || (packageGenerations.current.get(packageId) ?? 0) !== generation
    if (isStale) {
      if (opened?.viewId && opened?.token) await pagesRequest('/native/pages/close', { viewId: opened.viewId, token: opened.token }).catch(() => {})
      throw new Error('NATIVE_PAGE_OPEN_STALE')
    }
    return opened
  }, [])
  useEffect(() => {
    const panel = root.current?.querySelector<HTMLElement>('[data-testid="native-extension-pages"]')
    if (!panel) return
    let active = true
    const applyLatest = () => {
      if (!active) return
      const revision = latestRefreshRevision.current
      if (revision <= handledRevision.current) return
      const refreshButton = Array.from(panel.querySelectorAll('button')).find(button => button.textContent?.trim() === refreshLabel)
      if (!refreshButton || refreshButton.disabled) return
      handledRevision.current = revision
      refreshButton.click()
    }
    applyLatest()
    const observer = new MutationObserver(applyLatest)
    observer.observe(panel, { attributes: true, subtree: true, attributeFilter: ['disabled'] })
    return () => { active = false; observer.disconnect() }
  }, [refreshLabel, refreshRevision])
  return <div className="ofm_root" ref={root}><shared.NativeExtensionPagesPanel t={t} request={request} uiBase={managementBase()} /></div>
} })))

const middlewarePackages = [
  ['middleware-nowledge-mem', 'Nowledge'],
  ['middleware-aelios', 'Aelios'],
  ['middleware-respire-memory', 'Respire'],
] as const

interface NativeHostStatus { packages?: Array<{ id: string; state?: string }>; packagesManager?: { enabled?: boolean; packages?: Array<{ id: string; version?: string; enabled?: boolean }> } }

const middlewareVisibilityKey = (status?: NativeHostStatus) => {
  const manager = status?.packagesManager
  if (manager?.enabled !== true || !Array.isArray(manager.packages)) return ''
  return [...new Set(manager.packages.filter(row => row.enabled === false && middlewarePackages.some(([id]) => id === row.id)).map(row => row.id))].sort().join('|')
}

function NativeMiddlewareStatus({ onPageStatus }: { onPageStatus(disabledPackageIds: string[], refreshRevision: number, error: string): void }) {
  const { data, error, loading, reload } = useManagementResource<NativeHostStatus>('/native/status', true)
  const [refreshRevision, setRefreshRevision] = useState(0)
  const packageManager = data?.packagesManager
  const packageRows = packageManager?.enabled === true && Array.isArray(packageManager.packages) ? packageManager.packages : undefined
  const middlewareRows = (packageRows ?? []).filter(row => middlewarePackages.some(([id]) => id === row.id))
  const visibilityKey = middlewareVisibilityKey(data)
  const disabledPackageIds = useMemo(() => visibilityKey ? visibilityKey.split('|') : [], [visibilityKey])
  useLayoutEffect(() => { onPageStatus(disabledPackageIds, refreshRevision, error) }, [error, onPageStatus, refreshRevision, visibilityKey])
  const refreshStatus = async () => { await reload(); setRefreshRevision(value => value + 1) }
  return <Card className="native-middleware-status" aria-labelledby="native-middleware-status-title">
    <div className="native-section-heading"><div><h2 id="native-middleware-status-title">{text('Middleware 页面状态', 'Middleware page status')}</h2><p>{text('状态来自原生宿主；禁用的页面不会出现在下方页面列表中。', 'Status comes from the native host. Disabled pages are omitted from the page list below.')}</p></div><Button variant="outline" disabled={loading} onClick={() => { void refreshStatus() }}><RefreshCw size={14} />{text('刷新状态', 'Refresh status')}</Button></div>
    {loading && !data && <p role="status">{text('正在读取宿主状态…', 'Reading host status…')}</p>}
    {error && <p className="native-error" role="alert"><CircleAlert size={15} />{text('读取 middleware 状态失败：', 'Could not read middleware status: ')}{error}</p>}
    {data && !packageRows && <p className="native-note" role="status">{packageManager?.enabled === false ? text('当前宿主未启用原生包管理器，无法判断这些 middleware 包是否停用。', 'Native package management is disabled on this host, so middleware package enablement cannot be determined.') : text('宿主当前未提供原生包安装状态。', 'The host did not provide native package installation status.')}</p>}
    {packageRows && middlewareRows.length === 0 && <p className="native-note" role="status">{text('安装状态中未列出 Nowledge、Aelios 或 Respire middleware 包。', 'Installation status does not list the Nowledge, Aelios or Respire middleware packages.')}</p>}
    {middlewareRows.length > 0 && <ul className="native-middleware-list">{middlewareRows.map(row => {
      const name = middlewarePackages.find(([id]) => id === row.id)?.[1] ?? row.id
      const disabled = row.enabled === false
      const state = row.enabled === false ? text('已停用', 'Disabled') : row.enabled === true ? text('已启用', 'Enabled') : text('状态未知', 'Unknown')
      return <li className="native-middleware-row" key={row.id}><span><strong>{name}</strong> <code>{row.id}</code>{row.version && <small>{text('版本', 'Version')} {row.version}</small>}</span><Badge tone={disabled ? 'warning' : 'neutral'}>{state}</Badge></li>
    })}</ul>}
  </Card>
}

const text = (zh: string, en: string) => getLocale() === 'en' ? en : zh
const stateName = (state: string) => ({ ready: text('已就绪', 'Ready'), pending: text('等待登录', 'Sign-in needed'), disabled: text('已停用', 'Disabled'), unknown: text('状态未知', 'Unknown'), error: text('发生错误', 'Error'), 'logged-out': text('已退出', 'Signed out'), expired: text('已过期', 'Expired'), waiting: text('等待授权', 'Waiting for authorization'), completed: text('登录完成', 'Signed in'), cancelled: text('已取消', 'Cancelled'), failed: text('操作失败', 'Failed') }[state] ?? state)
const call = <T,>(scope: NativeChannel | undefined, method: string, params?: object, signal?: AbortSignal): Promise<T> => nativeRpc(management, scope, method, params, signal)

interface NativeTool {
  name: string
  packageId: string
  id: string
  version: string
  descriptor: { name: string; description: string; inputSchema: NativeSchema; accountRequired: boolean }
}

interface NativeToolResult { isError: boolean; result?: unknown; error?: { code?: string; message?: string } }

function AuthMethodStatus({ row }: { row: NativeMethodAvailability }) {
  const reason = row.reason || (row.missingCapabilities.length
    ? `${text('缺少宿主能力：', 'Missing host capabilities: ')}${row.missingCapabilities.join(', ')}`
    : '')
  return <div className="native-auth-method" role="listitem">
    <span>{row.method.label}</span><Badge tone={row.available ? 'success' : 'warning'}>
      {row.available ? text('可用', 'Available') : text('不可用', 'Unavailable')}
    </Badge>
    {!row.available && <small>{reason || text('当前环境无法使用此登录方式。', 'This sign-in method is unavailable in the current environment.')}</small>}
  </div>
}

function AuthMethodsStatus({ methods }: { methods: NativeMethodAvailability[] }) {
  return <div className="native-auth-methods" role="list" aria-label={text('登录方式可用状态', 'Sign-in method availability')}>
    {methods.length ? methods.map(row => <AuthMethodStatus key={row.method.id} row={row} />)
      : <p className="native-note" role="status">{text('此渠道未提供登录方式。', 'This channel does not provide a sign-in method.')}</p>}
  </div>
}

interface SnapshotImporter { names: Record<string, string>; kind: 'desktop' | 'cli'; setKind(value: 'desktop' | 'cli'): void; choose(id: string, file: File): Promise<void> }
function Fields({ schema, values, onChange, disabled, importer, stringArrays = false }: { schema: NativeSchema; values: Record<string, any>; onChange(value: Record<string, any>): void; disabled: boolean; importer?: SnapshotImporter; stringArrays?: boolean }) {
  return <>{inputFields(schema).map((field: any) => {
    const stringArray = stringArrays && field.type === 'array' && field.items?.type === 'string'
    const arrayValue = values[field.id] ?? field.default ?? []
    const stringArrayValue = Array.isArray(arrayValue) ? arrayValue.join('\n') : String(arrayValue)
    return <label className="native-field" key={field.id}>
      <span>{field.label}{field.required ? ' *' : ''}</span>
      {field.id === 'selection' && importer ? <div className="native-snapshot-import">
        <select aria-label={text('JSON 快照来源', 'JSON snapshot source')} value={importer.kind} disabled={disabled} onChange={event => importer.setKind(event.target.value as 'desktop' | 'cli')}><option value="desktop">{text('桌面账户快照', 'Desktop account snapshot')}</option><option value="cli">{text('CLI 账户快照', 'CLI account snapshot')}</option></select>
        <input type="file" accept=".json,application/json" aria-label={text('选择 JSON 快照', 'Choose JSON snapshot')} required={field.required && !values[field.id]} disabled={disabled} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void importer.choose(field.id, file) }} />
        <small>{importer.names[field.id] ?? text('尚未选择文件（最大 192 KiB）', 'No file selected (maximum 192 KiB)')}</small>
        <p className="native-note">{text('导入所选 JSON 快照，桌面账户变化需重新选择。文件内容不会显示或保存在浏览器；所选快照 15 分钟后失效，服务重启后需重新选择。', 'Imports the selected JSON snapshot. Select it again after desktop account changes. File contents are never displayed or saved in the browser. The selection expires after 15 minutes or a service restart.')}</p>
      </div> : stringArray ? <><textarea rows={3} aria-label={field.label} value={stringArrayValue} disabled={disabled} required={field.required} maxLength={field.maxItems ? field.maxItems * (field.items.maxLength ?? 253) + field.maxItems : undefined} onChange={event => onChange({ ...values, [field.id]: event.target.value })} /><small>{text('每行一项，也可以用逗号分隔。', 'Enter one item per line or separate items with commas.')}</small></>
        : !field.supported ? <span role="alert">{text('此输入类型需要宿主支持：', 'This input type requires host support: ')}{field.type}</span>
          : field.enum ? <select value={values[field.id] ?? field.default ?? ''} disabled={disabled} required={field.required} onChange={event => onChange({ ...values, [field.id]: event.target.value })}><option value="">{text('请选择', 'Select')}</option>{field.enum.map((value: any) => <option key={String(value)} value={String(value)}>{String(value)}</option>)}</select>
            : field.type === 'boolean' ? <input type="checkbox" checked={values[field.id] ?? field.default ?? false} disabled={disabled} onChange={event => onChange({ ...values, [field.id]: event.target.checked })} />
              : <Input type={field.sensitive ? 'password' : field.type === 'string' ? 'text' : 'number'} autoComplete="off" spellCheck={false} value={values[field.id] ?? field.default ?? ''} required={field.required} minLength={field.minLength} maxLength={field.maxLength} min={field.minimum} max={field.maximum} step={field.type === 'integer' ? 1 : 'any'} disabled={disabled} onChange={event => onChange({ ...values, [field.id]: event.target.value })} />}
    </label>
  })}</>
}

function toolInput(schema: NativeSchema, values: Record<string, any>) {
  const result: Record<string, any> = {}, required = new Set(schema.required ?? [])
  for (const [id, descriptor] of Object.entries(schema.properties ?? {}) as [string, any][]) {
    if (descriptor.type === 'array' && descriptor.items?.type === 'string') {
      let items = values[id] ?? descriptor.default
      if (typeof items === 'string') items = items.split(/[\r\n,，、]+/).map((value: string) => value.trim()).filter(Boolean)
      if (items === undefined) {
        if (required.has(id) || descriptor.minItems > 0) throw new Error(`INPUT_REQUIRED: ${descriptor.title ?? id}`)
        continue
      }
      if (!Array.isArray(items) || descriptor.minItems !== undefined && items.length < descriptor.minItems || descriptor.maxItems !== undefined && items.length > descriptor.maxItems || items.some((item: unknown) => typeof item !== 'string' || descriptor.items.minLength !== undefined && item.length < descriptor.items.minLength || descriptor.items.maxLength !== undefined && item.length > descriptor.items.maxLength || descriptor.items.enum && !descriptor.items.enum.includes(item))) throw new Error(`INPUT_INVALID: ${descriptor.title ?? id}`)
      if (items.length === 0) {
        if (required.has(id) || descriptor.minItems > 0) throw new Error(`INPUT_REQUIRED: ${descriptor.title ?? id}`)
        continue
      }
      result[id] = items
    } else {
      Object.assign(result, formInput({ properties: { [id]: descriptor }, required: required.has(id) ? [id] : [] }, values))
    }
  }
  return result
}

function NativeLogin({ channel, account, onClose, onChanged }: { channel: NativeChannel; account?: NativeAccount; onClose(): void; onChanged(): Promise<void> }) {
  const [methodId, setMethod] = useState(channel.authMethods.find(row => row.available)?.method.id ?? '')
  const [values, setValues] = useState<Record<string, any>>({})
  const [session, setSession] = useState<NativeSession>()
  const [presentation, setPresentation] = useState<NativePresentation>()
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [importNames, setImportNames] = useState<Record<string, string>>({}), [importKind, setImportKind] = useState<'desktop' | 'cli'>(importKindFor(channel.authMethods.find(row => row.available)?.method))
  const live = useRef(true), lock = useRef(false), pending = useRef<AbortController | undefined>(undefined), sessionRef = useRef<NativeSession | undefined>(undefined)
  const selectedMethod = channel.authMethods.find(row => row.method.id === methodId)
  const schema = session ? presentation?.inputSchema ?? { properties: {} } : selectedMethod?.method.inputSchema ?? {}
  const active = authPending(session)
  useEffect(() => () => { live.current = false; pending.current?.abort(); if (authPending(sessionRef.current)) void call(channel, 'auth.cancel', sessionParams(sessionRef.current)).catch(() => {}) }, [])
  const receive = async (next: NativeSession, signal: AbortSignal) => {
    if (!live.current || signal.aborted) return
    sessionRef.current = next; setSession(next); setValues({}); setImportNames({})
    if (authPending(next)) {
      const value = await call<NativePresentation>(channel, 'auth.presentation', sessionParams(next), signal)
      if (live.current && !signal.aborted) setPresentation(value)
    } else { setPresentation(undefined); await onChanged() }
  }
  const chooseSnapshot = async (id: string, file: File) => {
    if (lock.current) return
    lock.current = true; setBusy(true); setError('')
    setValues(current => { const next = { ...current }; delete next[id]; return next }); setImportNames({})
    const controller = new AbortController(); pending.current = controller
    try {
      // Validate byte size before reading. Never send a filesystem path or put
      // parsed JSON in React state, storage, or a visible error message.
      if (file.size < 1 || file.size > 192 * 1024) throw new Error('IMPORT_FILE_SIZE_INVALID')
      const value = parseImportSnapshot(await file.text(), file.size)
      const result = await call<{ selection: string }>(channel, 'imports.select', { kind: importKind, value }, controller.signal)
      if (typeof result.selection !== 'string' || !result.selection) throw new Error('IMPORT_SELECTION_INVALID')
      if (live.current && !controller.signal.aborted) { setValues(current => ({ ...current, [id]: result.selection })); setImportNames({ [id]: file.name }) }
    } catch (reason) {
      if (live.current && !controller.signal.aborted) setError((reason as Error)?.message === 'IMPORT_FILE_SIZE_INVALID' ? text('请选择不超过 192 KiB 的非空 JSON 文件。', 'Choose a nonempty JSON file no larger than 192 KiB.') : /^IMPORT_JSON_/.test((reason as Error)?.message) ? text('文件必须是有效的 JSON 对象。', 'The file must contain a valid JSON object.') : failureMessage(reason))
    } finally { if (live.current) { lock.current = false; setBusy(false) } }
  }
  const run = async (operation: 'begin' | 'step' | 'cancel', event?: FormEvent) => {
    event?.preventDefault()
    if (lock.current || operation === 'begin' && !selectedMethod?.available) return
    lock.current = true; setBusy(true); setError('')
    const controller = new AbortController(); pending.current = controller
    try {
      const input = operation === 'cancel' ? undefined : formInput(schema, values)
      if (operation !== 'cancel') setValues({})
      const next = await call<NativeSession>(channel, `auth.${operation}`, operation === 'begin'
        ? { methodId, input, ...(account ? { accountRef: account.accountRef, expectedRevision: account.revision } : {}) }
        : { ...sessionParams(session!), ...(operation === 'step' ? { input } : {}) }, controller.signal)
      await receive(next, controller.signal)
    } catch (reason) {
      if (live.current && !controller.signal.aborted) {
        setError(failureMessage(reason))
        // A failed step may have terminated the host transaction; do not leave
        // a stale verification-code form offering another step on that session.
        if (sessionRef.current) try {
          const current = await call<NativeSession>(channel, 'auth.get', sessionParams(sessionRef.current), controller.signal)
          if (live.current && !controller.signal.aborted) { sessionRef.current = current; setSession(current); if (!authPending(current)) { setPresentation(undefined); setValues({}) } }
        } catch { /* Keep the original operation error when reconciliation is unavailable. */ }
      }
    }
    finally { if (live.current) { lock.current = false; setBusy(false) } }
  }
  // Only a host-declared poll interval advances an input-free browser/device flow.
  useEffect(() => {
    if (!active || busy || !presentation?.pollIntervalMs || inputFields(schema).some((field: any) => field.required)) return
    const timer = setTimeout(() => { void run('step') }, Math.max(1000, Math.min(presentation.pollIntervalMs!, 30000)))
    return () => clearTimeout(timer)
  }, [session, presentation, busy])
  const url = presentationUrl(presentation?.url)
  return <WorkbenchDialog title={`${text('登录', 'Sign in to')} ${channel.name}`} onClose={onClose} busy={busy}>
    <div className="native-dialog-body"><p className="native-note"><ShieldCheck size={16} />{text('登录凭据交由本机宿主管理，不会写入浏览器存储。', 'Credentials are managed by the local host and are never saved in browser storage.')}</p>
      {!session && <label className="native-field"><span>{text('登录方式', 'Sign-in method')}</span><select value={methodId} disabled={busy} onChange={event => { setMethod(event.target.value); setValues({}); setImportNames({}); setImportKind(importKindFor(channel.authMethods.find(row => row.method.id === event.target.value)?.method)); setError('') }}>{channel.authMethods.map(row => <option key={row.method.id} value={row.method.id} disabled={!row.available}>{row.method.label}{row.available ? '' : ` (${row.reason ?? row.missingCapabilities.join(', ')})`}</option>)}</select></label>}
      {session && <p role="status"><Badge tone={session.state === 'completed' ? 'success' : 'neutral'}>{stateName(session.state)}</Badge>{active && ` · ${text('截止', 'Expires')} ${new Date(session.expiresAt).toLocaleTimeString()}`}</p>}
      {presentation?.message && <p>{presentation.message}</p>}
      {url && <a className="ui-button ui-button-outline" href={url} target="_blank" rel="noopener noreferrer">{text('打开授权页面', 'Open authorization page')}<ExternalLink size={14} /></a>}
      {presentation?.userCode && <p>{text('在授权页面输入：', 'Enter on the authorization page: ')}<code className="native-user-code">{presentation.userCode}</code></p>}
      {(session?.error || error) && <p role="alert" className="native-error">{error || session?.error?.message}</p>}
      {session && ['expired', 'cancelled', 'failed'].includes(session.state) && <p role={session.state === 'failed' ? 'alert' : 'status'} className={session.state === 'failed' ? 'native-error' : 'native-note'}>
        {session.state === 'expired' ? text('本次授权已过期，可以重新开始登录。', 'This authorization expired. You can start sign-in again.')
          : session.state === 'cancelled' ? text('本次授权已取消，可以重新开始登录。', 'This authorization was cancelled. You can start sign-in again.')
            : text('本次授权未完成，请检查错误提示后重试。', 'This authorization did not complete. Check the error and try again.')}
      </p>}
      {(!session || active) && <form onSubmit={event => void run(session ? 'step' : 'begin', event)}><Fields schema={schema} values={values} onChange={setValues} disabled={busy} importer={{ names: importNames, kind: importKind, setKind: value => { setImportKind(value); setImportNames({}); setValues(current => { const next = { ...current }; delete next.selection; return next }) }, choose: chooseSnapshot }} /><div className="native-actions"><Button type="submit" busy={busy} disabled={!selectedMethod?.available || inputFields(schema).some((field: any) => !field.supported)}>{session ? text('继续 / 检查授权', 'Continue / check authorization') : text('开始登录', 'Start sign-in')}</Button>{active && !busy && <Button variant="outline" onClick={() => void run('cancel')}>{text('取消登录', 'Cancel sign-in')}</Button>}{busy && <Button variant="outline" onClick={() => { pending.current?.abort(); onClose() }}>{text('取消当前登录', 'Cancel current sign-in')}</Button>}</div></form>}
      {session && !active && <div className="native-actions">{['expired', 'cancelled', 'failed'].includes(session.state) && <Button variant="outline" onClick={() => {
        sessionRef.current = undefined; setSession(undefined); setPresentation(undefined); setValues({}); setError('')
      }}>{text('重新开始登录', 'Start sign-in again')}</Button>}<Button onClick={onClose}>{text('关闭', 'Close')}</Button></div>}
    </div>
  </WorkbenchDialog>
}

function NativeAccountPanel({ channel, account, host, onChanged, onLogin, onAccountFilter, accountFilterRef }: { channel: NativeChannel; account: NativeAccount; host: Host; onChanged(): Promise<void>; onLogin(): void; onAccountFilter(value: string): void; accountFilterRef: { current: HTMLSelectElement | null } }) {
  const [models, setModels] = useState<NativeModel[]>([]), [usage, setUsage] = useState<NativeUsage>()
  const [mode, setMode] = useState(account.modelAllowlist?.length ? 'selected' : 'all'), [selected, setSelected] = useState(account.modelAllowlist ?? [])
  const [label, setLabel] = useState(account.label), [busy, setBusy] = useState(''), [error, setError] = useState(''), [message, setMessage] = useState('')
  const [result, setResult] = useState<ModelTestResult>(), [confirm, setConfirm] = useState<'logout' | 'remove'>(), [action, setAction] = useState<NativeAction>()
  const [actionResult, setActionResult] = useState('')
  const [actionValues, setActionValues] = useState<Record<string, any>>({})
  const live = useRef(true), lock = useRef(false), pending = useRef<AbortController | undefined>(undefined)
  const toolGeneration = useRef(0), toolPending = useRef<AbortController | undefined>(undefined)
  const activeAccountKey = accountKey(account.accountRef)
  const available = account.enabled && account.state === 'ready'
  const isSearch1Api = channel.packageId === 'tools-search1api'
  const [modelState, setModelState] = useState<'loading' | 'ready' | 'empty' | 'error' | 'unavailable'>(available ? 'loading' : 'unavailable')
  const [modelError, setModelError] = useState('')
  const [tools, setTools] = useState<NativeTool[]>([]), [toolState, setToolState] = useState<'loading' | 'ready' | 'empty' | 'error' | 'unavailable'>(available ? 'loading' : 'unavailable')
  const [toolError, setToolError] = useState(''), [activeTool, setActiveTool] = useState<NativeTool>()
  const [toolValues, setToolValues] = useState<Record<string, any>>({}), [toolResult, setToolResult] = useState('')
  useEffect(() => { setLabel(account.label); setSelected(account.modelAllowlist ?? []); setMode(account.modelAllowlist?.length ? 'selected' : 'all') }, [account.revision])
  const modelGeneration = useRef(0), modelPending = useRef<AbortController | undefined>(undefined)
  const loadModels = useCallback(async (method: 'models.list' | 'models.refresh', signal?: AbortSignal) => {
    const current = ++modelGeneration.current
    modelPending.current?.abort()
    const controller = new AbortController(), abort = () => controller.abort()
    modelPending.current = controller
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener('abort', abort, { once: true })
    setModelState('loading'); setModelError('')
    try {
      const value = await call<NativeModel[]>(channel, method, { accountRef: account.accountRef }, controller.signal)
      if (!Array.isArray(value)) throw new Error('NATIVE_MODELS_RESPONSE_INVALID')
      if (live.current && !controller.signal.aborted && current === modelGeneration.current) {
        setModels(value); setModelState(value.length ? 'ready' : 'empty')
      }
      return value
    } catch (reason) {
      if (live.current && !controller.signal.aborted && current === modelGeneration.current) {
        setModelError(failureMessage(reason)); setModelState('error')
      }
      throw reason
    } finally {
      signal?.removeEventListener('abort', abort)
      if (modelPending.current === controller) modelPending.current = undefined
    }
  }, [activeAccountKey, channel.packageId, channel.providerId])
  useEffect(() => {
    const controller = new AbortController(); pending.current = controller
    if (available) {
      void loadModels('models.list', controller.signal).catch(() => {})
    } else setModelState('unavailable')
    return () => {
      live.current = false
      controller.abort()
      pending.current?.abort()
      modelGeneration.current++
      modelPending.current?.abort()
    }
  }, [available, loadModels])
  const loadTools = useCallback(async () => {
    if (!isSearch1Api || !available) { setToolState('unavailable'); setTools([]); return }
    const current = ++toolGeneration.current
    toolPending.current?.abort()
    const controller = new AbortController(); toolPending.current = controller
    setToolState('loading'); setToolError(''); setTools([])
    try {
      const value = await call<NativeTool[]>(channel, 'tools.list', { accountRef: account.accountRef }, controller.signal)
      if (!Array.isArray(value)) throw new Error('NATIVE_TOOLS_RESPONSE_INVALID')
      if (live.current && !controller.signal.aborted && current === toolGeneration.current) {
        setTools(value); setToolState(value.length ? 'ready' : 'empty')
      }
    } catch (reason) {
      if (live.current && !controller.signal.aborted && current === toolGeneration.current) {
        setToolError(failureMessage(reason)); setToolState('error')
      }
    } finally {
      if (toolPending.current === controller) toolPending.current = undefined
    }
  }, [activeAccountKey, available, channel.packageId, channel.providerId, isSearch1Api])
  useEffect(() => {
    live.current = true
    if (isSearch1Api && available) void loadTools()
    else setToolState('unavailable')
    return () => { toolGeneration.current++; toolPending.current?.abort() }
  }, [available, isSearch1Api, loadTools])
  const run = async (operation: string, job: (signal: AbortSignal) => Promise<any>, options: { changed?: boolean; success?: string } = {}) => {
    if (lock.current) return
    lock.current = true; setBusy(operation); setError(''); setMessage(''); setConfirm(undefined)
    if (operation === 'models') { setModelError(''); setModelState('loading') }
    const controller = new AbortController(); pending.current = controller
    let jobCompleted = false
    try {
      await job(controller.signal)
      if (!live.current || controller.signal.aborted) return
      jobCompleted = true
      setMessage(options.success ?? text('操作完成', 'Operation completed'))
      if (options.changed) await onChanged()
    } catch (reason) {
      if (live.current && !controller.signal.aborted) {
        if (operation === 'models' && !jobCompleted) { setModelError(failureMessage(reason)); setModelState('error') }
        else setError(failureMessage(reason))
      }
    }
    finally { if (live.current) { lock.current = false; setBusy('') } }
  }
  const update = (patch: object) => run('save', signal => call(channel, 'accounts.update', { accountRef: account.accountRef, patch: { expectedRevision: account.revision, ...patch } }, signal), { changed: true })
  return <Card className="native-account-panel">
    <header className="native-section-heading"><div><h3>{account.label}</h3><p>{account.maskedHint ?? text('无可展示的凭据提示', 'No credential hint')}</p></div><Badge tone={available ? 'success' : 'neutral'}>{account.enabled ? stateName(account.state) : stateName('disabled')}</Badge></header>
    {account.error && <p className="native-error" role="alert">{account.error.message}</p>}
    <div className="native-account-settings"><label className="native-field"><span>{text('账户名称', 'Account name')}</span><Input value={label} maxLength={128} disabled={!!busy} onChange={event => setLabel(event.target.value)} /></label><Button variant="outline" disabled={!!busy || !label.trim() || label === account.label} onClick={() => void update({ label: label.trim() })}>{text('保存名称', 'Save name')}</Button></div>
    <div className="native-actions"><Button variant="outline" disabled={!!busy} onClick={() => void update({ enabled: !account.enabled })}>{account.enabled ? text('停用账户', 'Disable account') : text('启用账户', 'Enable account')}</Button><Button variant="outline" disabled={!!busy || !account.enabled} onClick={onLogin}>{text('重新登录', 'Sign in again')}</Button><Button variant="outline" disabled={!!busy || !account.enabled || account.state === 'logged-out'} onClick={() => void run('refresh', signal => call(channel, 'accounts.refresh', { accountRef: account.accountRef, expectedRevision: account.revision }, signal), { changed: true })}>{text('刷新授权', 'Refresh authorization')}</Button><Button variant="ghost" disabled={!!busy || account.state === 'logged-out'} onClick={() => setConfirm('logout')}>{text('退出登录', 'Sign out')}</Button><Button variant="ghost" disabled={!!busy} onClick={() => setConfirm('remove')}>{text('移除账户', 'Remove account')}</Button></div>
    {confirm && <div className="native-confirm" role="alert"><p>{confirm === 'remove' ? text('从本机移除此账户及其凭据？此操作不能撤销。', 'Remove this account and its credentials from this machine? This cannot be undone.') : text('退出后本机凭据会被撤销，需要重新登录才能调用。', 'Signing out revokes local credentials. Sign in again to make requests.')}</p><Button onClick={() => void run(confirm, signal => call(channel, `accounts.${confirm}`, { accountRef: account.accountRef, expectedRevision: account.revision }, signal), { changed: true })}>{text('确认', 'Confirm')}</Button><Button variant="ghost" onClick={() => setConfirm(undefined)}>{text('取消', 'Cancel')}</Button></div>}
    <section className="native-models" aria-busy={modelState === 'loading'}><div className="native-section-heading"><div><h3>{text('账户模型', 'Account models')}</h3><p>{text('模型列出不代表已通过真实调用。测试经过统一路由，可能选择同渠道的其他就绪账户。', 'A listing does not confirm a live request. Tests use the shared route and may select another ready account in this channel.')}</p></div><label className="native-model-account-filter"><span>{text('筛选账号', 'Filter by account')}</span><select ref={accountFilterRef} aria-label={text('按账号筛选模型', 'Filter models by account')} value={accountKey(account.accountRef)} onChange={event => onAccountFilter(event.target.value)}>{channel.accounts.map(row => <option key={accountKey(row.accountRef)} value={accountKey(row.accountRef)}>{row.label}</option>)}</select></label><Button variant="outline" disabled={!!busy || !available} onClick={() => void run('models', signal => loadModels('models.refresh', signal), { changed: true })}><RefreshCw size={14} />{text('刷新模型', 'Refresh models')}</Button></div>
      <div className="native-actions"><label><input type="radio" name="native-model-mode" checked={mode === 'all'} disabled={!!busy} onChange={() => setMode('all')} /> {text('全部模型（包括以后新增）', 'All models, including future additions')}</label><label><input type="radio" name="native-model-mode" checked={mode === 'selected'} disabled={!!busy} onChange={() => setMode('selected')} /> {text('仅所选模型', 'Selected models only')}</label></div>
      {mode === 'selected' && selected.length === 0 && <p className="native-note">{text('请至少选择一个模型；如需停用所有模型，请停用账户。', 'Select at least one model; disable the account to stop all requests.')}</p>}
      {modelState === 'loading' && <p className="native-note" role="status">{text('正在读取此账户的模型…', 'Loading models for this account…')}</p>}
      {modelState === 'unavailable' && <p className="native-note" role="status">{text('账户就绪并启用后可读取模型。', 'Enable a ready account to load its models.')}</p>}
      {modelState === 'empty' && <p className="native-note" role="status">{text('此账户当前没有可用模型。可刷新后重试。', 'This account has no available models. Refresh to try again.')}</p>}
      {modelState === 'error' && <p className="native-error" role="alert"><CircleAlert size={15} />{text('读取此账户的模型失败：', 'Could not load this account’s models: ')}{modelError}</p>}
      {models.map(model => <div className="native-model-row" key={model.id}><label><input type="checkbox" checked={mode === 'all' || selected.includes(model.id) || !!model.upstreamId && selected.includes(model.upstreamId)} disabled={!!busy || mode === 'all'} onChange={event => setSelected(current => event.target.checked ? [...new Set([...current, model.id])] : current.filter(id => id !== model.id && id !== model.upstreamId))} /><span><strong>{model.name ?? model.id}</strong><code>{model.id}</code><small>{model.operationKinds.join(' · ')}{model.contextWindow ? ` · ${model.contextWindow.toLocaleString()} context` : ''}</small></span></label><Button variant="ghost" disabled={!!busy || !available || !model.operationKinds.includes('chat') || !!account.modelAllowlist?.length && !account.modelAllowlist.includes(model.id) && !(model.upstreamId && account.modelAllowlist.includes(model.upstreamId))} onClick={() => void run('test', async signal => { setResult(undefined); const value = await host.testModel(publicModelId(channel, model), signal); if (!signal.aborted) setResult(value) }, { success: text('调用已完成', 'Request completed') })}>{text('测试调用', 'Test request')}</Button></div>)}
      <div className="native-actions"><Button disabled={!!busy || mode === 'selected' && selected.length === 0} onClick={() => void update({ modelAllowlist: mode === 'all' ? [] : selected })}>{text('保存模型选择', 'Save model selection')}</Button><Button variant="ghost" onClick={() => host.navigate('models')}>{text('打开模型总览', 'Open model catalog')}<ArrowRight size={14} /></Button></div>
      {result && <div className="native-test-result" role="status"><strong>{result.ok ? text('调用成功', 'Request succeeded') : text('调用失败', 'Request failed')}</strong><pre>{result.text}</pre><small>{result.latencyMs} ms</small></div>}
    </section>
    {isSearch1Api && <section className="native-tools" aria-busy={toolState === 'loading'}><div className="native-section-heading"><div><h3>{text('Search1API 工具', 'Search1API tools')}</h3><p>{text('工具列表和输入项来自当前已安装包的宿主接口。', 'Tool names and inputs come from the installed package through the native host.')}</p></div><Button variant="outline" disabled={!!busy || !available || toolState === 'loading'} onClick={() => void loadTools()}><RefreshCw size={14} />{text('刷新工具', 'Refresh tools')}</Button></div>
      {toolState === 'loading' && <p className="native-note" role="status">{text('正在读取此账户可用的工具…', 'Loading tools available to this account…')}</p>}
      {toolState === 'unavailable' && <p className="native-note" role="status">{text('账户就绪并启用后可读取工具。', 'Enable a ready account to load its tools.')}</p>}
      {toolState === 'empty' && <p className="native-note" role="status">{text('宿主返回的工具列表为空。', 'The host returned no tools for this account.')}</p>}
      {toolState === 'error' && <p className="native-error" role="alert"><CircleAlert size={15} />{text('读取工具失败：', 'Could not load tools: ')}{toolError}</p>}
      {toolState === 'ready' && <div className="native-tool-list">{tools.map(row => <article className="native-tool-row" key={row.name}><div><h4>{row.descriptor.name}</h4><code>{row.name}</code><p>{row.descriptor.description}</p></div><Button variant="outline" disabled={!!busy || !available} onClick={() => { setActiveTool(row); setToolValues({}); setToolResult(''); setError('') }}>{text('使用工具', 'Use tool')}</Button></article>)}</div>}
      {activeTool && <form className="native-confirm native-tool-form" onSubmit={event => { event.preventDefault(); void run('tool', async signal => {
        setToolResult('')
        const response = await call<NativeToolResult>(channel, 'tools.call', { name: activeTool.name, input: toolInput(activeTool.descriptor.inputSchema, toolValues), accountRef: account.accountRef }, signal)
        if (response.isError) throw new Error(`${response.error?.code ?? 'TOOL_CALL_FAILED'}: ${response.error?.message ?? text('工具调用失败', 'Tool call failed')}`)
        if (!signal.aborted) { setToolResult(JSON.stringify(response.result ?? null, null, 2).slice(0, 8192)); setActiveTool(undefined); setToolValues({}) }
      }, { success: text('工具调用已完成', 'Tool call completed') }) }}><h4>{activeTool.descriptor.name}</h4><p>{activeTool.descriptor.description}</p><Fields schema={activeTool.descriptor.inputSchema} values={toolValues} onChange={setToolValues} disabled={!!busy} stringArrays /><Button type="submit" disabled={!!busy || inputFields(activeTool.descriptor.inputSchema).some((field: any) => !field.supported && !(field.type === 'array' && field.items?.type === 'string'))}>{text('执行工具', 'Run tool')}</Button><Button variant="ghost" disabled={!!busy} onClick={() => setActiveTool(undefined)}>{text('取消', 'Cancel')}</Button></form>}
      {toolResult && <div className="native-test-result" role="status" aria-label={text('工具调用结果', 'Tool call result')}><pre>{toolResult}</pre></div>}
    </section>}
    <section><div className="native-section-heading"><h3>{text('额度与账户操作', 'Usage and account actions')}</h3><Button variant="outline" disabled={!!busy || !available} onClick={() => void run('usage', async signal => { const value = await call<NativeUsage>(channel, 'usage.read', { accountRef: account.accountRef }, signal); if (!signal.aborted) setUsage(value) })}>{text('读取额度', 'Read usage')}</Button></div>{usage && <div className="native-usage" role="status"><p>{usage.state === 'known' ? `${text('余额', 'Credits')}: ${usage.credits ?? '—'} · ${text('调用', 'Calls')}: ${usage.calls ?? '—'}` : text('额度未知，请以官方账户页面为准。', 'Usage is unknown. Check the official account page.')}</p>{usage.windows.map(window => <p key={window.id}>{window.id}: {window.state === 'known' ? `${window.remaining ?? '—'} / ${window.limit ?? '—'} ${window.unit}` : text('未知', 'Unknown')}</p>)}</div>}
      <div className="native-actions">{channel.actions.map(row => <Button key={row.id} variant="outline" disabled={!!busy || !available} onClick={() => { setAction(row); setActionValues({}) }}>{row.label}</Button>)}</div>
      {action && <form className="native-confirm" onSubmit={event => { event.preventDefault(); void run('action', async signal => { const id = crypto.randomUUID(); const response = await call<{ state: string; result?: unknown; error?: { message: string } }>(channel, 'actions.invoke', { requestId: id, idempotencyKey: id, actionId: action.id, accountRef: account.accountRef, input: formInput(action.inputSchema, actionValues), state: 'pending' }, signal); if (response.state !== 'succeeded') throw new Error(response.error?.message ?? stateName(response.state)); if (!signal.aborted) { setAction(undefined); setActionValues({}); setActionResult(JSON.stringify(response.result ?? null, null, 2).slice(0, 8192)) } }, { changed: true, success: text('请求已完成，请核对返回结果。', 'Request completed. Check the returned result.') }) }}><h4>{action.label}</h4><p>{text('此操作可能产生以下影响：', 'This action may have these effects: ')}{action.sideEffects.join(' · ') || text('未声明', 'Not declared')}</p><Fields schema={action.inputSchema} values={actionValues} onChange={setActionValues} disabled={!!busy} /><Button type="submit" disabled={!!busy || inputFields(action.inputSchema).some((field: any) => !field.supported)}>{text('确认执行', 'Confirm action')}</Button><Button variant="ghost" disabled={!!busy} onClick={() => setAction(undefined)}>{text('取消', 'Cancel')}</Button></form>}
      {actionResult && <pre className="native-test-result" role="status">{actionResult}</pre>}
    </section>
    {busy && <p role="status">{text('正在执行…', 'Working…')}</p>}{message && <p role="status" className="native-success"><Check size={15} />{message}</p>}{error && <p role="alert" className="native-error"><CircleAlert size={15} />{error}</p>}
  </Card>
}

export function NativeAccounts({ host }: { host: Host }) {
  const [channels, setChannels] = useState<NativeChannel[]>([]), [selected, setSelected] = useState(''), [selectedAccount, setSelectedAccount] = useState('')
  const [nativePageStatus, setNativePageStatus] = useState<NativePageRefresh>({ disabledPackageIds: [], refreshRevision: 0, refreshError: '' })
  const updateNativePageStatus = useCallback((disabledPackageIds: string[], refreshRevision: number, refreshError: string) => {
    setNativePageStatus(current => current.refreshRevision === refreshRevision && current.refreshError === refreshError && current.disabledPackageIds.join('|') === disabledPackageIds.join('|')
      ? current
      : { disabledPackageIds, refreshRevision, refreshError })
  }, [])
  const accountFilterRef = useRef<HTMLSelectElement>(null), restoreAccountFilterFocus = useRef(false)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [login, setLogin] = useState<{ account?: NativeAccount }>()
  const live = useRef(true), request = useRef<AbortController | undefined>(undefined), generation = useRef(0)
  const reload = useCallback(async () => {
    const current = ++generation.current; request.current?.abort(); const controller = new AbortController(); request.current = controller
    setLoading(true)
    try { const value = await call<{ channels: NativeChannel[] }>(undefined, 'channels.list', {}, controller.signal); if (live.current && current === generation.current) { setChannels(value.channels); setError('') } }
    catch (reason) { if (live.current && !controller.signal.aborted && current === generation.current) setError(failureMessage(reason)) }
    finally { if (live.current && current === generation.current) setLoading(false) }
  }, [])
  useEffect(() => { void reload(); return () => { live.current = false; request.current?.abort() } }, [reload])
  const changed = async () => { await reload(); try { await host.refresh() } catch (reason) { if (live.current) setError(text('账户操作已完成，模型总览刷新失败：', 'Account operation completed; model catalog refresh failed: ') + failureMessage(reason)) } }
  const channel = channels.find(row => channelKey(row) === selected)
  const account = channel?.accounts.find(row => accountKey(row.accountRef) === selectedAccount) ?? channel?.accounts[0]
  const changeAccountFilter = (value: string) => {
    restoreAccountFilterFocus.current = document.activeElement === accountFilterRef.current
    setSelectedAccount(value)
  }
  useLayoutEffect(() => {
    if (restoreAccountFilterFocus.current) {
      restoreAccountFilterFocus.current = false
      accountFilterRef.current?.focus({ preventScroll: true })
    }
  }, [selectedAccount])
  return <div className="native-page" data-testid="native-accounts"><header className="dashboard-heading"><div><div className="heading-eyebrow">WORKSPACE / NATIVE ACCOUNTS</div><h1>{text('原生账户与模型', 'Native accounts and models')}</h1><p>{text('通过 OFM 原生宿主管理登录、账户、模型与渠道操作。', 'Manage sign-in, accounts, models and channel actions through the OFM native host.')}</p></div><Button variant="outline" disabled={loading} onClick={() => void reload()}><RefreshCw size={15} />{text('刷新', 'Refresh')}</Button></header>
    {error && <Card className="native-error" role="alert"><CircleAlert size={17} /><div>{error}<p>{text('若原生宿主尚未启用，请使用已启用原生渠道的产品入口。', 'If the native host is not enabled, use a product entry with native channels enabled.')}</p></div></Card>}
    {loading && channels.length === 0 && <p role="status">{text('正在读取原生渠道…', 'Loading native channels…')}</p>}
    {!loading && !error && channels.length === 0 && <Card><p>{text('尚无已安装的原生渠道。', 'No native channels are installed.')}</p><Button onClick={() => host.navigate('plugins')}>{text('打开扩展市场', 'Open extension marketplace')}</Button></Card>}
    {channel ? (
      <>
        <Button className="native-back" variant="ghost" onClick={() => { setSelected(''); setSelectedAccount('') }}>
          <ArrowLeft size={15} />{text('全部原生渠道', 'All native channels')}
        </Button>
        <div className="native-detail">
          <Card className="native-sidebar">
            <h2>{channel.name}</h2>
            <p><code>{channel.packageId}</code> · {channel.packageVersion}</p>
            <Badge>{stateName(channel.state)}</Badge>
            <h3>{text('本机账户', 'Local accounts')}</h3>
            {channel.accounts.map(row => (
              <button className={'native-account-link' + (account && accountKey(row.accountRef) === accountKey(account.accountRef) ? ' active' : '')} key={accountKey(row.accountRef)} onClick={() => setSelectedAccount(accountKey(row.accountRef))}>
                <strong>{row.label}</strong>
                <small>{row.enabled ? stateName(row.state) : stateName('disabled')}</small>
              </button>
            ))}
            <Button disabled={!channel.authMethods.some(row => row.available) || ['disabled', 'error'].includes(channel.state)} onClick={() => setLogin({})}>
              <KeyRound size={14} />{text('添加账户', 'Add account')}
            </Button>
            <h3>{text('登录方式', 'Sign-in methods')}</h3>
            <AuthMethodsStatus methods={channel.authMethods} />
          </Card>
          <div className="native-main">
            {channel.error && <p className="native-error" role="alert">{channel.error.message}</p>}
            {account ? (
              <NativeAccountPanel key={accountKey(account.accountRef) + ':' + account.enabled + ':' + account.state} channel={channel} account={account} host={host} onChanged={changed} onLogin={() => setLogin({ account })} onAccountFilter={changeAccountFilter} accountFilterRef={accountFilterRef} />
            ) : (
              <Card>
                <h3>{text('先添加一个账户', 'Add an account to begin')}</h3>
                <p>{channel.actions.length || channel.packageId === 'tools-search1api' ? text('此工具需要先登录并启用账户，之后才会显示可执行操作。', 'Sign in and enable an account to see available tools.') : text('完成登录后可读取模型、选择可用范围并测试调用。', 'After signing in, load models, select the allowed set and test a request.')}</p>
                <Button disabled={!channel.authMethods.some(row => row.available) || ['disabled', 'error'].includes(channel.state)} onClick={() => setLogin({})}>
                  <KeyRound size={14} />{channel.actions.length || channel.packageId === 'tools-search1api' ? text('登录工具账户', 'Sign in to use tools') : text('添加账户', 'Add account')}
                </Button>
              </Card>
            )}
          </div>
        </div>
      </>
    ) : (
      <div className="native-grid">
        {channels.map(row => (
          <Card className="native-channel" key={channelKey(row)}>
            <div className="native-section-heading">
              <h2>{row.name}</h2>
              <Badge tone={row.state === 'ready' ? 'success' : 'neutral'}>{stateName(row.state)}</Badge>
            </div>
            <p><code>{row.packageId} / {row.providerId}</code> · {row.packageVersion}</p>
            <p>{row.accounts.length} {text('个本机账户', 'local accounts')} · {row.authMethods.length ? text('登录方式：', 'Sign-in methods: ') + row.authMethods.map(entry => entry.method.label).join(' / ') : text('无可用登录方式', 'No available sign-in method')}</p>
            <AuthMethodsStatus methods={row.authMethods} />
            <Button variant="outline" onClick={() => setSelected(channelKey(row))}>
              {text('管理账户与模型', 'Manage accounts and models')}<ArrowRight size={14} />
            </Button>
          </Card>
        ))}
      </div>
    )}
    <NativeMiddlewareStatus onPageStatus={updateNativePageStatus} />
    <Suspense fallback={<p role="status">{text('正在读取扩展页面…', 'Loading extension pages…')}</p>}><NativePages {...nativePageStatus} /></Suspense>
    {channel && login && <NativeLogin key={channelKey(channel)} channel={channel} account={login.account} onClose={() => setLogin(undefined)} onChanged={changed} />}
  </div>
}
