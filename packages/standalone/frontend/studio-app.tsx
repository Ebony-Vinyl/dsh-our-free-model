import { createRoot } from 'react-dom/client'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Activity, Boxes, Coffee, Database, Languages, Monitor, Moon, Sun, UsersRound, Workflow } from './system/icons'
import './theme.mjs'
import './app.css'
import './workbench.css'
import './workspace.css'
import { getLocale, switchLocale, t } from './i18n.mjs'
import { failureMessage, management, useManagementResource } from './management'
import { useDocumentActive } from './runtime/activity'
import { Resource, useResource } from './runtime/resource'
import { DelayedLoading, PageBoundary } from './runtime/page-boundary'
import { pages } from './runtime/pages'
import LocalStudio from './local-hub'
import type { ClientCatalog } from './agents'
import type { Host, LocalStudioPage, ModelTestResult, Stats } from './types'
import './studio-entry.css'

const NativeAccounts = pages.native.Component
const Library = pages.library.Component
const Agents = pages.agents.Component
const SponsorPage = pages.sponsor.Component
const Usage = lazy(() => import('./usage').then(({ Usage }) => ({ default: Usage })))
const Workflows = lazy(() => import('./workflows'))

const localPages = new Set<LocalStudioPage>([
  'overview', 'models', 'chat', 'router', 'review', 'guard', 'research', 'vision', 'retrieval', 'structured',
  'image', 'video', 'voice', 'agents', 'channels', 'monitor', 'benchmarks', 'settings',
])
const sections = [
  { id: 'studio', Icon: Boxes, label: t('lh.nav.title') },
  { id: 'workflows', Icon: Workflow, label: getLocale() === 'en' ? 'Workflows' : '工作流' },
  { id: 'native', Icon: UsersRound, label: getLocale() === 'en' ? 'Accounts' : '原生账户' },
  { id: 'clients', Icon: Monitor, label: t('ag.clients') },
  { id: 'library', Icon: Database, label: t('nav.library') },
  { id: 'usage', Icon: Activity, label: t('nav.usage') },
  { id: 'sponsor', Icon: Coffee, label: getLocale() === 'en' ? 'Sponsor' : '赞助商' },
] as const

function readRoute() {
  const page = new URL(window.location.href).searchParams.get('page')
  const section = sections.find(item => item.id === page)?.id ?? 'studio'
  const initialPage = localPages.has(page as LocalStudioPage) ? page as LocalStudioPage : 'overview'
  return { section, initialPage }
}

function notifyHost(type: 'ofm:open-eac' | 'ofm:open-extensions' | 'ofm:open-models' | 'ofm:open-subscriptions' | 'ofm:refresh-models') {
  window.parent.postMessage({ type }, window.location.origin)
}

function StudioApp() {
  const [{ section, initialPage }, setRoute] = useState(readRoute)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const [error, setError] = useState('')
  const locale = getLocale()
  const documentActive = useDocumentActive()
  const summary = useManagementResource<ClientCatalog>('/summary', section === 'clients')
  const statsResource = useMemo(() => new Resource<Stats>({
    request: signal => management('/stats', undefined, signal, { timeoutMs: 10000 }),
    interval: 15000,
  }), [])
  const stats = useResource(statsResource, section === 'usage')

  useEffect(() => {
    if (section === 'usage') return statsResource.start()
  }, [section, statsResource])

  useEffect(() => {
    const syncRoute = () => { setRoute(readRoute()); setError('') }
    window.addEventListener('popstate', syncRoute)
    return () => window.removeEventListener('popstate', syncRoute)
  }, [])

  useEffect(() => {
    const updateTheme = (event: StorageEvent) => {
      if (event.key !== 'ofm-theme') return
      const next = event.newValue === 'dark' ? 'dark' : 'light'
      document.documentElement.dataset.theme = next
      setTheme(next)
    }
    window.addEventListener('storage', updateTheme)
    return () => window.removeEventListener('storage', updateTheme)
  }, [])

  const host = useMemo<Host>(() => ({
    navigate: target => {
      switch (target) {
        case 'eac': return notifyHost('ofm:open-eac')
        case 'plugins': return notifyHost('ofm:open-extensions')
        case 'models': return notifyHost('ofm:open-models')
        case 'subscriptions': return notifyHost('ofm:open-subscriptions')
      }
      if (target === section || !sections.some(item => item.id === target)) return
      const url = new URL(window.location.href)
      url.searchParams.set('page', target)
      history.pushState(history.state, '', url)
      setRoute(readRoute())
      setError('')
    },
    refresh: async () => {
      if (section === 'usage') {
        await statsResource.refresh()
        return
      }
      notifyHost('ofm:refresh-models')
      if (section === 'clients') await summary.reload()
    },
    copy: async (value: string) => { await navigator.clipboard.writeText(value) },
    getApiKey: async () => { throw new Error('API_KEYS_UNAVAILABLE') },
    rotateKey: async () => { throw new Error('API_KEYS_UNAVAILABLE') },
    logout: async () => { throw new Error('HOST_SESSION_REQUIRED') },
    error: reason => setError(reason.message),
    testModel: (model, signal) => management<ModelTestResult>('/models/test', { model }, signal, { timeoutMs: 330_000 }),
    refreshModels: async (_probe, signal) => { signal.throwIfAborted(); notifyHost('ofm:refresh-models'); return undefined },
    saveSettings: async () => { throw new Error('SETTINGS_UNAVAILABLE') },
    clearLaneExits: async () => { throw new Error('LANE_EXITS_UNAVAILABLE') },
    request: (path, body, timeoutMs, signal) => management(path, body, signal, { timeoutMs }),
  }), [section, statsResource, summary.reload])

  const changeTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    setTheme(next)
    try { localStorage.setItem('ofm-theme', next) } catch { /* 本页主题仍立即切换。 */ }
  }

  const changeLocale = () => switchLocale(locale === 'en' ? 'zh' : 'en')
  const themeLabel = t(theme === 'dark' ? 'nav.themeLight' : 'nav.themeDark')
  const dataError = section === 'clients' ? summary.error
    : section === 'usage' && !stats.data && stats.error ? failureMessage(stats.error) : ''
  const retryPending = section === 'clients' ? summary.loading : stats.pending
  const awaitingData = (section === 'clients' && !summary.data) || (section === 'usage' && !stats.data)
  return <div className="studio-portal">
    <a className="studio-portal-skip" href="#studio-main">{locale === 'en' ? 'Skip to content' : '跳到主要内容'}</a>
    <header className="studio-portal-header">
      <div className="studio-portal-brand">Our Free Model</div>
      <nav className="studio-portal-nav" aria-label={locale === 'en' ? 'Studio sections' : '工作室页面'}>
        {sections.map(({ id, Icon, label }) => <button key={id} type="button" aria-current={section === id ? 'page' : undefined} onClick={() => host.navigate(id)}>
          <Icon size={16} aria-hidden="true" />{label}
        </button>)}
      </nav>
      <div className="studio-portal-controls">
        <button className="studio-portal-tool" type="button" onClick={changeLocale} aria-label={locale === 'en' ? '切换到中文' : 'Switch to English'} title={locale === 'en' ? '切换到中文' : 'Switch to English'}><Languages size={16} />{locale === 'en' ? '中文' : 'EN'}</button>
        <button className="studio-portal-tool" type="button" onClick={changeTheme} aria-label={themeLabel} title={themeLabel}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button>
      </div>
    </header>
    <main className="studio-portal-main" id="studio-main" tabIndex={-1}>
      {error && !dataError && <div className="studio-portal-error" role="alert"><span>{error}</span><button className="studio-portal-tool" type="button" onClick={() => setError('')}>{t('action.close')}</button></div>}
      {dataError && <div className="studio-portal-error" role="alert">
        <span>{dataError}</span>
        <button className="studio-portal-tool" type="button" disabled={retryPending} onClick={() => void host.refresh().then(() => setError(''), reason => setError(failureMessage(reason)))}>{t('action.retry')}</button>
      </div>}
      <PageBoundary key={section}>
        <Suspense fallback={<DelayedLoading />}>
          {awaitingData && !dataError && (documentActive ? <DelayedLoading /> : <p role="status">{t('lh.state.offline')}</p>)}
          {section === 'studio' && <LocalStudio host={host} initialPage={initialPage} />}
          {section === 'workflows' && <Workflows />}
          {section === 'native' && <NativeAccounts host={host} />}
          {section === 'clients' && summary.data && <Agents summary={summary.data} active host={host} subscriptionsInHost />}
          {section === 'library' && <Library active />}
          {section === 'usage' && stats.data && <Usage stats={stats.data} active host={host} />}
          {section === 'sponsor' && <SponsorPage />}
        </Suspense>
      </PageBoundary>
    </main>
  </div>
}

const root = document.getElementById('studio-root')
if (root) createRoot(root).render(<StudioApp />)
