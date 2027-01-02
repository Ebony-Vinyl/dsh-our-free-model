import { createRoot } from 'react-dom/client'
import { memo, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { AlertCircle } from './system/icons'
import { Sidebar, Topbar, pageIdsFor, filterPluginPages, FEEDBACK_ENABLED } from './components/shell'
import { filterEacChannelModels, isEacModels } from './eac-models'
import { Overview } from './components/overview'
import { t, getLocale as locale, switchLocale } from './i18n.mjs'
import { managementTransport } from './management-transport'
import { CommunityDialog } from './components/community-dialog'
import { DisclaimerDialog } from './components/disclaimer-dialog'
import { DesktopUpdatePrompt } from './desktop-update-prompt'
import type { UpdateSignal } from './desktop-update-types'
import { ToastProvider } from './components/ui'
import type { Host, LocalStudioPage, Page, PluginPage as PluginPageRecord, ProbeOutcome, ServiceSettings, Summary, Stats } from './types'
import { canRevalidate, Resource, useResource, useResourceData, useResourceSelection } from './runtime/resource'
import { deduplicate, resetRequests } from './runtime/requests'
import { resetManagementResources } from './management'
import { PageActivity, useDocumentActive } from './runtime/activity'
import { usePagePosition, usePageRoute } from './runtime/route'
import { DelayedLoading, PageBoundary } from './runtime/page-boundary'
import { channelPages, pages, preloadIdlePages, setPluginPreloads } from './runtime/pages'
import { CommandPalette } from './runtime/command-palette'
import { Models } from './models'
import { Usage } from './usage'
import './app.css'
import './workbench.css'
import './plugins.css'
import './plugin-page.css'
import { SponsorNotice } from './sponsor'
import './feedback.css'

const API = '/api/management'
const platform = document.getElementById('root')?.dataset.loginPlatform ?? (/Windows/i.test(navigator.userAgent) ? 'windows' : /Macintosh|Mac OS/i.test(navigator.userAgent) ? 'macos' : 'unsupported')
const terminalName = platform === 'windows' ? 'PowerShell' : t('app.terminal')
type Request = <T = any>(path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<T>
const messageOf = (error: unknown) => error instanceof Error ? error.name === 'TimeoutError' ? t('err.timeout') : error.message : t('err.requestFailed')
const NO_PLUGIN_PAGES: PluginPageRecord[] = []
const PERSISTENT_PAGES: Page[] = ['models', 'usage', 'leaderboard', 'settings']
const LocalStudio = pages['local-hub'].Component

function LoginScreen({ request }: { request: Request }) {
  const [key, setKey] = useState(''), [error, setError] = useState(''), [status, setStatus] = useState(''), [busy, setBusy] = useState(false)
  const command = platform === 'windows'
    ? '$ofmLogin = Get-Content -LiteralPath "$env:USERPROFILE\\.our-free-model\\settings.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $(if ($ofmLogin.managementKey) { $ofmLogin.managementKey } else { $ofmLogin.forwardKey }) | Set-Clipboard'
    : platform === 'macos'
      ? `node -e 'const fs = require("node:fs"); const {execFileSync} = require("node:child_process"); const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const key = settings.managementKey ?? settings.forwardKey; if (typeof key !== "string" || !key.trim()) throw new Error("missing login token"); execFileSync("/usr/bin/pbcopy", [], {input: key});' "$HOME/.our-free-model/settings.json"`
      : `node -e 'const fs = require("node:fs"); const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const key = settings.managementKey ?? settings.forwardKey; if (typeof key !== "string" || !key.trim()) throw new Error("missing login token"); process.stdout.write(key + "\\n");' "$HOME/.our-free-model/settings.json"`
  const submit = async (event: FormEvent) => { event.preventDefault(); if (busy) return; setBusy(true); setError(''); try { await request('/session', { key: key.trim() }); setKey(''); window.dispatchEvent(new CustomEvent('ofm:logged-in')) } catch (reason) { setError(messageOf(reason)) } finally { setBusy(false) } }
  const openTerminal = async () => { if (platform === 'unsupported' || busy) return; setBusy(true); setStatus(t.format('login.opening', { terminal: terminalName })); try { await request('/login/terminal', {}, 15000); setStatus(t.format('login.requested', { terminal: terminalName })); document.getElementById('login-key')?.focus() } catch (reason) { setStatus(t.format('login.openFailed', { detail: messageOf(reason) })) } finally { setBusy(false) } }
  const copyCommand = async () => { try { await navigator.clipboard.writeText(command); setStatus(t.format('login.commandCopied', { terminal: terminalName })) } catch { const input = document.getElementById('login-command') as HTMLTextAreaElement | null; input?.focus(); input?.select(); setStatus(t.format('login.copyNotAllowed', { key: platform === 'macos' ? 'Command+C' : 'Ctrl+C' })) } }
  return <section id="login-screen" className="login-shell" data-testid="login-screen"><div className="login-card login-card-enter"><span className="login-card-glow" aria-hidden="true" /><div className="brand-mark" aria-hidden="true">ofm<span>.</span></div>
    <span className="eyebrow">OUR FREE MODEL / LOCAL CONSOLE</span><h1>{t('login.heading')}</h1><p>{t('login.intro')}</p>
    <form id="login-form" onSubmit={event => { void submit(event) }}><label htmlFor="login-key">{t('login.tokenLabel')}</label><input id="login-key" name="key" type="password" autoComplete="off" placeholder="ofm-…" required value={key} onChange={event => setKey(event.target.value)} /><button className={"primary" + (busy ? " is-busy" : "")} type="submit" disabled={busy}>{busy && <span className="ui-spinner" aria-hidden="true" />}<span className="login-submit-label">{t('login.submit')}</span> <span aria-hidden="true">→</span></button></form>
    {error && <p id="login-error" role="alert" className="error login-error-enter">{error}</p>}<div className="login-help"><h2>{t('login.noToken')}</h2><p id="login-terminal-help">{platform === 'unsupported' ? t('login.manualHint') : t.format('login.autoHint', { terminal: terminalName })}</p>
      <button id="login-terminal" className="secondary" type="button" data-login-platform={platform} disabled={platform === 'unsupported' || busy} onClick={() => void openTerminal()}>{t.format('login.openButton', { terminal: platform === 'windows' ? ' PowerShell ' : t('app.terminal') })}</button><p id="login-help-status" role="status">{status}</p><details><summary>{t('login.manualHeading')}</summary><p>{t('login.pathBefore')}<code>.our-free-model/settings.json</code>{t('login.pathAfter')}<code>managementKey</code>{t('login.fieldAfter')}</p><label id="login-command-label" htmlFor="login-command">{t('login.commandLabel')}</label><textarea id="login-command" readOnly rows={4} spellCheck={false} value={command} /><button id="copy-login-command" className="text-button" type="button" onClick={() => void copyCommand()}>{t('login.copyCommand')}</button></details></div><small>{t('login.note')}</small><div className="login-lang-row"><button className="text-button" type="button" data-testid="login-lang" onClick={() => switchLocale(locale() === 'zh' ? 'en' : 'zh')}>{locale() === 'zh' ? t('login.switchToEnglish') : t('nav.switchToChinese')}</button></div></div></section>
}
function LoadingScreen() { return <div id="loading-screen" className="loading-screen"><div className="loading-inner"><div className="brand-mark loading-brand">ofm<span>·</span></div><span className="loading-bar" aria-hidden="true"><span className="loading-bar-fill" /></span><p>{t('ui.connecting')}</p></div></div> }
function ChannelMount({ kind, summary, active }: { kind: 'channels' | 'eac'; summary: Summary & { reload(): void }; active: boolean }) {
  const [module, setModule] = useState<Awaited<ReturnType<typeof channelPages.channels>>>(); const [failed, setFailed] = useState(false); const [attempt, setAttempt] = useState(0); const generation = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const current = ++generation.current; let alive = true
    setFailed(false)
    void channelPages[kind]().then(value => { if (alive && current === generation.current) setModule(value) }).catch(() => { if (alive && current === generation.current) setFailed(true) })
    return () => { alive = false; generation.current++ }
  }, [kind, attempt])
  useEffect(() => {
    if (!module || !active || !root.current) return
    root.current.id = 'channel-root'
    module.show(kind, summary)
    root.current.removeAttribute('id')
  }, [module, kind, summary, active])
  useEffect(() => () => { module?.hide() }, [module])
  if (failed) return <div className="channel-error" role="alert"><span>{t('ui.channelFailed')}</span><button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>{t('action.retry')}</button></div>
  return <><div ref={root} className="ofm_root" />{!module && <DelayedLoading delay={200}><p role="status">{t('ui.loadingChannels')}</p></DelayedLoading>}</>
}
type RuntimeResources = { summary: Resource<Summary>; stats: Resource<Stats> }
const selectShell = (summary: Summary | undefined) => summary ? {
  version: summary.version, networkMode: summary.networkMode, count: summary.catalog.length,
  enabled: summary.settings.enabled, pages: summary.plugins?.pages ?? NO_PLUGIN_PAGES,
} : undefined

const PageContent = memo(function PageContent({ name, resources, host, active, documentActive, pluginPage, onNotice, onCommunity, studioPage, openStudio }: { name: Page; resources: RuntimeResources; host: Host; active: boolean; documentActive: boolean; pluginPage?: PluginPageRecord; onNotice(message: string): void; onCommunity(): void; studioPage: LocalStudioPage; openStudio(page: LocalStudioPage): void }) {
  const summary = useResourceData(resources.summary, active && documentActive)
  const needsStats = name === 'overview' || name === 'usage'
  const stats = useResourceData(resources.stats, active && documentActive && needsStats)
  const statsState = useResource(resources.stats, active && documentActive && needsStats && stats === undefined)
  const channelSummary = useMemo(() => summary ? { ...summary, reload: () => { void host.refresh().catch(host.error) } } : undefined, [summary, host])
  if (!summary) return <DelayedLoading />
  if (needsStats && !stats) return statsState.error
    ? <div className="page-error" role="alert"><h1 tabIndex={-1}>{locale() === 'en' ? 'Statistics are temporarily unavailable' : '统计数据暂时无法读取'}</h1><p>{messageOf(statsState.error)}</p><button type="button" className="ui-button ui-button-outline" onClick={() => { void resources.stats.refresh().catch(host.error) }}>{t('action.retry')}</button></div>
    : <DelayedLoading />
  let content: ReactNode
  if (pluginPage) { const Component = pages['plugin-page'].Component; content = <Component page={pluginPage} onNotice={onNotice} /> }
  else if (name === 'overview' && stats) content = <Overview summary={summary} stats={stats} host={host} openStudio={openStudio} />
  else if (name === 'local-hub') content = <LocalStudio host={host} initialPage={studioPage} />
  else if (name === 'models') content = <Models summary={summary} host={host} active={active} onOpenStudio={openStudio} />
  else if (name === 'usage' && stats) content = <Usage stats={stats} host={host} active={active} />
  else if (name === 'leaderboard') { const Component = pages.leaderboard.Component; content = <Component host={host} active={active} /> }
  else if ((name === 'channels' || name === 'eac') && channelSummary) content = <ChannelMount kind={name} summary={channelSummary} active={active} />
  else if (name === 'feedback') { const Component = pages.feedback.Component; content = FEEDBACK_ENABLED ? <Component version={summary.version} active={active} onCommunity={onCommunity} /> : null }
  else { const Component = pages[name as keyof typeof pages]?.Component; content = Component ? <Component summary={summary} stats={stats} version={summary.version} host={host} active={active} /> : null }
  return <PageActivity value={active && documentActive}><Suspense fallback={<DelayedLoading />}>{content}</Suspense></PageActivity>
})

function PageStage({ name, active, ...props }: { name: Page; active: boolean; documentActive: boolean; resources: RuntimeResources; host: Host; pluginPage?: PluginPageRecord; onNotice(message: string): void; onCommunity(): void; studioPage: LocalStudioPage; openStudio(page: LocalStudioPage): void }) {
  return <div className="page-stage" data-page-stage={name} hidden={!active} inert={!active} tabIndex={-1} aria-label={props.pluginPage?.title ?? name}>
    <PageBoundary><PageContent name={name} active={active} {...props} /></PageBoundary>
  </div>
}

function App() {
  const [mode, setMode] = useState<'loading' | 'login' | 'ready'>('loading')
  const [notice, setNotice] = useState(''), [error, setError] = useState('')
  const [studioPage, setStudioPage] = useState<LocalStudioPage>('overview')
  const [communityOpen, setCommunityOpen] = useState(false)
  const [disclaimerOpen, setDisclaimerOpen] = useState(false)
  const [desktopUpdate, setDesktopUpdate] = useState<UpdateSignal>({ available: false, version: '' })
  const generation = useRef(0)
  const settingsWrite = useRef(0)
  const sessionLifetime = useRef(new AbortController())
  const onUnauthorized = useRef<(reason: string) => void>(() => {})
  const request = useCallback<Request>(async <T,>(path: string, body?: unknown, timeoutMs = 10000, signal?: AbortSignal) => {
    const current = generation.current
    const combined = signal ? AbortSignal.any([signal, sessionLifetime.current.signal]) : sessionLifetime.current.signal
    const send = (requestSignal: AbortSignal) => managementTransport<T>(API + path, {
      body, timeoutMs, signal: requestSignal, locale: locale(), t, signOutOn401: path !== '/session',
      onUnauthorized: reason => { if (current === generation.current) onUnauthorized.current(reason.message) },
    })
    const value = await (body === undefined ? deduplicate(`app:${current}:${path}:${timeoutMs}`, send, combined) : send(combined))
    combined.throwIfAborted()
    if (current !== generation.current) throw new Error(t('err.sessionChanged'))
    return value
  }, [])
  const resources = useMemo<RuntimeResources>(() => ({
    summary: new Resource<Summary>({ request: signal => request('/summary', undefined, 10000, signal), interval: 30000,
      merge: (incoming, previous, changed) => {
        const catalog = incoming.catalog.filter(row => !isEacModels(row))
        return {
          ...incoming, settings: changed && previous ? previous.settings : incoming.settings,
          catalog,
          eacCatalog: filterEacChannelModels(catalog), eacPreview: [],
        }
      } }),
    stats: new Resource<Stats>({ request: signal => request('/stats', undefined, 10000, signal), interval: 15000 }),
  }), [request])
  const selectedShell = useResourceSelection(resources.summary, selectShell)
  const shell = selectedShell ?? selectShell(resources.summary.read().data)
  const pluginPages = useMemo(() => filterPluginPages(shell?.pages ?? NO_PLUGIN_PAGES), [shell?.pages])
  useEffect(() => setPluginPreloads(pluginPages.map(entry => entry.id)), [pluginPages])
  const pageIds = useMemo(() => pageIdsFor(pluginPages), [pluginPages])
  const { page, visited, navigate, reset } = usePageRoute(pageIds, mode === 'ready')
  useEffect(() => {
    if (page !== 'local-hub') setStudioPage('overview')
  }, [page])
  const openStudio = useCallback((next: LocalStudioPage) => {
    setStudioPage(next)
    navigate('local-hub')
    setError('')
    setNotice('')
  }, [navigate])
  const documentActive = useDocumentActive()
  const enterLogin = useCallback((reason = '') => {
    generation.current++
    sessionLifetime.current.abort()
    sessionLifetime.current = new AbortController()
    resources.summary.reset()
    resources.stats.reset()
    resetManagementResources()
    resetRequests()
    reset()
    setError(reason)
    setNotice('')
    setCommunityOpen(false)
    setDisclaimerOpen(false)
    setDesktopUpdate({ available: false, version: '' })
    setMode('login')
  }, [resources, reset])
  onUnauthorized.current = enterLogin
  const loadData = useCallback(async (force = false) => {
    const results = await Promise.allSettled(force
      ? [resources.summary.refresh(), resources.stats.refresh()]
      : [resources.summary.revalidate(), resources.stats.revalidate()])
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }, [resources])
  const host = useMemo<Host>(() => ({
    navigate: next => {
      const target = next === 'local-models' || next === 'multimodal-studio' ? 'local-hub' : next
      if (pageIds.includes(target)) {
        navigate(target)
        setError('')
        setNotice('')
      }
    },
    refresh: () => loadData(true),
    copy: async value => { await navigator.clipboard.writeText(value); setNotice(t('notice.copied')) },
    getApiKey: async () => (await request<{ key: string }>('/key')).key,
    rotateKey: async () => (await request<{ key: string }>('/key/rotate', { confirm: true })).key,
    logout: async () => { await request('/logout', {}); enterLogin(t('notice.signedOut')) },
    error: reason => setError(messageOf(reason)),
    testModel: (model, signal) => request('/models/test', { model }, 330000, signal),
    refreshModels: async (probe, signal) => {
      const value = await request<{ probe?: ProbeOutcome }>('/models/refresh', { probe }, 300000, signal)
      if (!signal.aborted) await loadData(true)
      return value?.probe
    },
    saveSettings: async (settings: Partial<ServiceSettings>) => {
      const write = ++settingsWrite.current
      const value = await request<{ settings: ServiceSettings; lan?: Summary['lan'] }>('/settings', settings)
      if (write === settingsWrite.current) startTransition(() => resources.summary.update(previous => ({ ...previous, settings: value.settings, ...(value.lan ? { lan: value.lan } : {}) })))
      return value.settings
    },
    clearLaneExits: async () => { const value = await request<{ exits: number }>('/lane/clear', {}); return Number(value?.exits) || 0 },
    request: (path, body, timeoutMs, signal) => request(path, body, timeoutMs, signal),
  }), [navigate, loadData, request, enterLogin, resources])
  usePagePosition(page, mode === 'ready')
  useEffect(() => {
    const unauthorized = () => enterLogin(t('err.sessionExpired'))
    window.addEventListener('ofm:unauthorized', unauthorized)
    return () => window.removeEventListener('ofm:unauthorized', unauthorized)
  }, [enterLogin])
  useEffect(() => {
    let alive = true, pending = false, done = false
    const controller = new AbortController()
    const token = new URLSearchParams(location.hash.slice(1)).get('login')
    let bootstrapConsumed = false
    if (token) history.replaceState(history.state, '', location.pathname + location.search)
    const bootstrap = async () => {
      if (!alive || pending || done || !canRevalidate()) return
      pending = true
      const current = generation.current
      try {
        if (token && !bootstrapConsumed) { await request('/session', { bootstrapToken: token }, 10000, controller.signal); bootstrapConsumed = true }
        await loadData()
        if (alive && current === generation.current && resources.summary.read().data) { done = true; setMode('ready') }
      } catch (reason) {
        if (!alive || controller.signal.aborted || !canRevalidate()) return
        if (current !== generation.current) { done = true; return }
        done = true
        if (resources.summary.read().data) { setMode('ready'); setError(messageOf(reason)) }
        else enterLogin((reason as { status?: number })?.status === 401 && !token ? '' : messageOf(reason))
      } finally { pending = false }
    }
    const resume = () => { void bootstrap() }
    resume()
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      alive = false
      controller.abort()
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [request, loadData, resources, enterLogin])
  useEffect(() => {
    if (mode !== 'ready') return
    const summaryStop = resources.summary.start(), statsStop = resources.stats.start()
    const report = () => {
      const reason = resources.summary.read().error ?? resources.stats.read().error
      startTransition(() => setError(reason ? messageOf(reason) : ''))
    }
    const offSummary = resources.summary.subscribe(report), offStats = resources.stats.subscribe(report)
    return () => { offSummary(); offStats(); summaryStop(); statsStop() }
  }, [mode, resources])
  useEffect(() => mode === 'ready' && documentActive ? preloadIdlePages() : undefined, [mode, documentActive])
  useEffect(() => {
    if (mode !== 'ready') return
    const controller = new AbortController()
    void request<{ acknowledged?: boolean }>('/disclaimer', undefined, 10000, controller.signal)
      .then(value => { if (!controller.signal.aborted && value.acknowledged !== true) setDisclaimerOpen(true) }).catch(() => {})
    return () => controller.abort()
  }, [mode, request])
  const openCommunity = useCallback(() => setCommunityOpen(true), [])
  const openDisclaimer = useCallback(() => setDisclaimerOpen(true), [])
  const summary = resources.summary.read().data
  if (mode === 'loading') return <LoadingScreen />
  if (mode === 'login') return <LoginScreen request={async (...args) => {
    const result = await request(...args)
    if (args[0] === '/session') {
      try { await loadData(true) }
      finally { if (resources.summary.read().data) { setError(''); setMode('ready') } }
    }
    return result
  }} />
  return <ToastProvider><div id="app" className="app-shell">
    <a className="skip-link" href="#console-main" onClick={event => {
      event.preventDefault()
      const target = document.querySelector<HTMLElement>('[data-page-stage]:not([hidden]) h1, [data-page-stage]:not([hidden])')
      if (target) { target.tabIndex = -1; target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'start' }) }
    }}>{locale() === 'en' ? 'Skip to page content' : '跳至页面内容'}</a>
    <aside className="sidebar"><Sidebar page={page} summary={summary} host={host} pluginPages={pluginPages} onDisclaimer={openDisclaimer} desktopUpdate={desktopUpdate} engineAvailable={summary?.engine?.available === true || summary?.engine?.optional === true} /></aside>
    <main id="console-main" tabIndex={-1}><header className="topbar"><Topbar page={page} summary={summary} pluginPages={pluginPages} onCommunity={openCommunity} /><CommandPalette onCommunity={openCommunity} host={host} pageIds={pageIds} pluginPages={pluginPages} onDisclaimer={openDisclaimer} /></header>
      {shell?.networkMode === 'fixture' && <div className="notice test-mode-notice notice-enter" role="alert">{t('notice.fixtureMode')}</div>}
      {notice && <div className="notice notice-enter" role="status">{notice}<button className="text-button" onClick={() => setNotice('')}>{t('action.close')}</button></div>}
      {error && <div className="notice error-notice notice-enter" role="alert"><AlertCircle size={16} /><span>{error}</span><button className="text-button" onClick={() => { setError(''); void loadData().catch(host.error) }}>{t('action.retry')}</button></div>}
      <section className="page">{visited.filter(name => pageIds.includes(name) && (name === page || PERSISTENT_PAGES.includes(name))).map(name => <PageStage key={name} name={name} active={page === name} documentActive={documentActive} resources={resources} host={host} pluginPage={pluginPages.find(entry => entry.id === name)} onNotice={setNotice} onCommunity={openCommunity} studioPage={studioPage} openStudio={openStudio} />)}</section>
      <footer>OUR FREE MODEL <span>·</span> {t('footer.note')}</footer>
    </main>
    <SponsorNotice targetId="ofm-sponsor-menu-desktop" placement="side" />
    {communityOpen && <CommunityDialog onClose={() => setCommunityOpen(false)} />}
    <DisclaimerDialog open={disclaimerOpen} onClose={() => setDisclaimerOpen(false)} />
    <DesktopUpdatePrompt active={mode === 'ready'} onUpdate={setDesktopUpdate} />
  </div></ToastProvider>
}
createRoot(document.getElementById('root')!).render(<PageBoundary><App /></PageBoundary>)
